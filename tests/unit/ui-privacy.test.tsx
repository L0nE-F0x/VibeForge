import fs from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../src/core/store/config.js";
import type { AuditEvent, Workspace } from "../../src/shared/api.js";
import { diagnosticsText } from "../../src/ui/components/Help.js";
import { AuditLogPanel } from "../../src/ui/components/security/AuditLogPanel.js";
import { maskAddress, maskBranch, maskCode, maskPath, maskSecrets, PrivacyPill, StaticPrivacyProvider, useShownPath } from "../../src/ui/privacy.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { FilesPanel } from "../../src/ui/views/code/FilesPanel.js";
import { HomeWorkspacesSection } from "../../src/ui/views/Home.js";

/** Shows one path the way useShownPath() does. */
function Shown({ path }: { path: string }) {
  return <span>{useShownPath()(path)}</span>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Privacy / Streamer Mode masking helpers", () => {
  it("masks workspace and system paths without leaking usernames or folder names", () => {
    expect(maskPath("/home/lonefox/Projects/secret-client", "/home/lonefox")).toBe("~/••••/••••");
    expect(maskPath("~/Projects", "/home/lonefox")).toBe("~/••••");
    expect(maskPath("/etc/vibeforge/config", "")).toBe("/••••/••••");
    expect(maskPath("client-repo/api")).toBe("••••/••••");
    expect(maskPath("")).toBe("");
    expect(maskPath("/home/alice/private-app", "/home/alice")).not.toContain("alice");
    expect(maskPath("/home/alice/private-app", "/home/alice")).not.toContain("private-app");
  });

  it("masks git branch names", () => {
    expect(maskBranch("feat/secret-launch-42")).toBe("••••••");
    expect(maskBranch("main")).toBe("••••••");
    expect(maskBranch(null)).toBe("");
    expect(maskBranch("")).toBe("");
  });

  it("masks Tailscale and remote addresses while keeping loopback readable", () => {
    expect(maskAddress("https://workstation.tail9a2f.ts.net")).toBe("https://••••••••.ts.net");
    expect(maskAddress("https://box.tail1234.ts.net:8443")).toBe("https://••••••••.ts.net:8443");
    expect(maskAddress("http://192.168.1.42:8080")).toBe("http://••••••••:8080");
    expect(maskAddress("http://127.0.0.1:4737")).toBe("http://127.0.0.1:4737");
    expect(maskAddress("http://localhost:5173")).toBe("http://localhost:5173");
  });

  it("masks pairing tokens and Sync machine codes", () => {
    const token = `vf_${"a1".repeat(16)}`;
    expect(maskCode(token)).toBe(`vf_${"•".repeat(16)}`);
    expect(maskCode(token)).not.toContain("a1");
    expect(maskCode("ABC1234-DEF5678-GHI9012")).toBe("••••-••••-••••");
  });

  it("scrubs secrets, Tailscale hostnames, home usernames, and private/Tailscale IPs", () => {
    const sample = [
      "Using sk-ant-api03-abcdefghijklmnopqrstuvwx",
      "Connected to desktop.tail77ab.ts.net at 100.88.12.34",
      "Workspace /home/lonefox/secret-repo on 192.168.1.50",
      "Local loopback 127.0.0.1:4737 stays ok",
    ].join("\n");
    const masked = maskSecrets(sample);
    expect(masked).not.toContain("sk-ant-api03");
    expect(masked).toContain("[REDACTED]");
    expect(masked).not.toContain("desktop.tail77ab.ts.net");
    expect(masked).toContain("••••••••.ts.net");
    expect(masked).not.toContain("lonefox");
    expect(masked).not.toContain("100.88.12.34");
    expect(masked).not.toContain("192.168.1.50");
    expect(masked).toContain("127.0.0.1:4737");
  });
});

describe("Privacy / Streamer Mode UI rendering & CSS guarantees", () => {
  it("renders PrivacyPill only when Privacy Mode is active", () => {
    const offHtml = renderToStaticMarkup(
      <StaticPrivacyProvider active={false}>
        <PrivacyPill />
      </StaticPrivacyProvider>,
    );
    expect(offHtml).toBe("");

    const onHtml = renderToStaticMarkup(
      <StaticPrivacyProvider active={true}>
        <PrivacyPill />
      </StaticPrivacyProvider>,
    );
    expect(onHtml).toContain("privacy-pill");
    expect(onHtml).toContain("Privacy Mode");
  });

  it("masks workspace paths in HomeWorkspacesSection when Privacy Mode is active", () => {
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Client Portal", path: "/home/alice/Projects/acme-confidential", dockUrl: "" },
    ];
    const renderHome = (active: boolean) =>
      renderToStaticMarkup(
        <NavProvider>
          <ToastProvider>
            <ConfirmProvider>
              <StaticPrivacyProvider active={active}>
                <HomeWorkspacesSection
                  workspaces={workspaces}
                  categories={[]}
                  home="/home/alice"
                  live={[]}
                  attention={new Map()}
                  onOpen={() => undefined}
                />
              </StaticPrivacyProvider>
            </ConfirmProvider>
          </ToastProvider>
        </NavProvider>,
      );

    const visible = renderHome(false);
    expect(visible).toContain("~/Projects/acme-confidential");

    const masked = renderHome(true);
    expect(masked).not.toContain("acme-confidential");
    expect(masked).not.toContain("alice");
    expect(masked).toContain("~/••••/••••");
  });

  it("useShownPath shows ~/… normally and masks the path in Privacy Mode", () => {
    const render = (active: boolean) =>
      renderToStaticMarkup(
        <StaticPrivacyProvider active={active}>
          <Shown path="/home/alice/Projects/acme-confidential" />
        </StaticPrivacyProvider>,
      );
    expect(render(false)).toContain("acme-confidential");
    const masked = render(true);
    expect(masked).not.toContain("acme-confidential");
    expect(masked).not.toContain("alice");
    expect(masked).toContain("••••");
  });

  it("masks the Files panel's folder, in its text and its tooltip, in Privacy Mode", () => {
    const root = "/home/alice/Projects/acme-confidential";
    const render = (active: boolean) =>
      renderToStaticMarkup(
        <ToastProvider>
          <StaticPrivacyProvider active={active}>
            <FilesPanel root={root} onInsert={() => undefined} />
          </StaticPrivacyProvider>
        </ToastProvider>,
      );
    expect(render(false)).toContain("acme-confidential");
    const masked = render(true);
    expect(masked).not.toContain("acme-confidential");
    expect(masked).not.toContain("alice");
  });

  it("masks secret-like strings and Tailscale hosts in AuditLogPanel summaries when Privacy Mode is active", () => {
    const events: AuditEvent[] = [
      {
        id: "a1",
        at: "2026-12-02T11:00:00.000Z",
        category: "phone",
        action: "connect",
        outcome: "ok",
        summary: "Connected via mybox.tail99aa.ts.net with token ghp_1234567890abcdefghijklmnop",
      },
    ];
    const html = renderToStaticMarkup(
      <ToastProvider>
        <ConfirmProvider>
          <StaticPrivacyProvider active={true}>
            <AuditLogPanel initialEvents={events} />
          </StaticPrivacyProvider>
        </ConfirmProvider>
      </ToastProvider>,
    );
    expect(html).not.toContain("mybox.tail99aa.ts.net");
    expect(html).not.toContain("ghp_1234567890");
    expect(html).toContain("••••••••.ts.net");
    expect(html).toContain("[REDACTED]");
  });

  it("scrubs secrets and optionally applies Privacy Mode masking in Help diagnosticsText", async () => {
    const logLines = [
      "INFO token=sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      "INFO Authorization: Bearer secret_token_value_1234567890",
      "INFO tailnet host studio.tail42cd.ts.net",
      "INFO home /home/lonefox/work/app",
    ];
    vi.stubGlobal("window", {
      vibeforge: {
        call: vi.fn(async (method: string) => {
          if (method === "app.logTail") return logLines;
          if (method === "app.computer") return null;
          return null;
        }),
        on: vi.fn(() => () => undefined),
        pathForFile: vi.fn(() => ""),
      },
    });

    const settings = defaultSettings();
    settings.security.secretScrubbing = true;
    settings.security.privacyMode = false;
    const scrubbed = await diagnosticsText(undefined, [], settings);
    expect(scrubbed).not.toContain("sk-proj-");
    expect(scrubbed).not.toContain("secret_token_value_1234567890");
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).toContain("studio.tail42cd.ts.net");

    settings.security.privacyMode = true;
    const streamSafe = await diagnosticsText(undefined, [], settings);
    expect(streamSafe).not.toContain("studio.tail42cd.ts.net");
    expect(streamSafe).not.toContain("lonefox");
    expect(streamSafe).toContain("••••••••.ts.net");

    settings.security.secretScrubbing = false;
    settings.security.privacyMode = false;
    const unscrubbed = await diagnosticsText(undefined, [], settings);
    expect(unscrubbed).toContain("sk-proj-abcdefghijklmnopqrstuvwxyz1234");
  });

  it("enforces zero hover-to-reveal CSS rules on masked elements for stream safety", () => {
    const css = fs.readFileSync("src/ui/styles/security.css", "utf8");
    expect(css).toContain(".privacy-masked");
    expect(css).not.toMatch(/\.privacy-masked[^}]*:hover/);
  });
});
