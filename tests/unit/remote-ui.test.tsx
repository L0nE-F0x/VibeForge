import fs from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../src/core/store/config.js";
import { parseRailView as parseRailViewFromCore } from "../../src/core/service/orchestrator-utils.js";
import {
  KEY,
  packScreenOps,
  parseRemotePairInput,
  SCREEN_BTN_LEFT,
  SCREEN_BTN_MIDDLE,
  SCREEN_BTN_RIGHT,
  SCREEN_OP_COPY,
  SCREEN_OP_FILL,
  SCREEN_OP_JPEG,
  SCREEN_OP_RESIZE,
  SCREEN_OP_RGBA,
  unpackScreenOps,
  type RemoteDeskPayload,
  type RemoteMachine,
  type RemoteOrchestratorPayload,
  type RemoteScreenInfo,
  type RemoteSessionPayload,
  type SyncMachine,
} from "../../src/shared/api.js";
import { parseRailView, resolveSettingsStep } from "../../src/shared/orchestrator-settings.js";
import { CompanionCard, isDesktopCompanionDevice } from "../../src/ui/components/CompanionCard.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";
import { railKey, railViews, VIEWS } from "../../src/ui/rail.js";
import { ConfirmProvider, isRoute, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { StepUpProvider } from "../../src/ui/step-up.js";
import { RemoteButton } from "../../src/ui/views/orchestrator/OrchestratorTopTools.js";
import { clearQueuedVibyAttachments, hasQueuedVibyAttachments, queueVibyAttachment, VibyComposer } from "../../src/ui/views/orchestrator/VibyComposer.js";
import { RemoteView } from "../../src/ui/views/Remote.js";
import {
  applyScreenOp,
  captureCanvasPng,
  clientToDesktopCoords,
  computeCanvasTransform,
  RemoteCanvas,
  rfbButtonForPointerButton,
  rfbMaskFromDomButtons,
  StickyKeyboardController,
} from "../../src/ui/views/remote/RemoteCanvas.js";
import { maskMachineName, unpairedSyncSuggestions } from "../../src/ui/views/remote/RemoteMachineBar.js";
import { RemoteSideDrawer } from "../../src/ui/views/remote/RemoteSideDrawer.js";

vi.mock("../../src/ui/voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ui/voice.js")>()),
  MicButton: () => null,
}));

function wrapProviders(node: React.ReactNode, privacyActive = false) {
  return (
    <NavProvider>
      <ToastProvider>
        <ConfirmProvider>
          <StaticPrivacyProvider active={privacyActive}>
            <StepUpProvider>{node}</StepUpProvider>
          </StaticPrivacyProvider>
        </ConfirmProvider>
      </ToastProvider>
    </NavProvider>
  );
}

function makeMachine(overrides: Partial<RemoteMachine> = {}): RemoteMachine {
  return {
    id: "rm_studio",
    name: "studio-arch",
    url: "https://studio-arch.tail99ab.ts.net",
    syncDeviceId: "DEV-STUDIO-1",
    addedAt: "2026-12-07T10:00:00.000Z",
    lastSeenAt: "2026-12-07T12:00:00.000Z",
    state: "working",
    workingCount: 2,
    waitingCount: 1,
    readOnly: false,
    screenAvailable: true,
    version: "3.25.0",
    error: null,
    ...overrides,
  };
}

function makeScreenInfo(overrides: Partial<RemoteScreenInfo> = {}): RemoteScreenInfo {
  return {
    available: true,
    compositor: "Hyprland",
    monitors: [
      { name: "DP-1", width: 2560, height: 1440, focused: true },
      { name: "HDMI-A-1", width: 1920, height: 1080, focused: false },
    ],
    activeMonitor: "DP-1",
    workspaces: [
      { id: 1, name: "1", monitor: "DP-1", windows: 3, active: true },
      { id: 2, name: "2", monitor: "DP-1", windows: 2, active: false },
      { id: 3, name: "3", monitor: "HDMI-A-1", windows: 1, active: false },
    ],
    activeWorkspace: 1,
    canSwitchWorkspace: true,
    canFocusApp: true,
    canPower: true,
    readOnly: false,
    ...overrides,
  };
}

function makeDeskPayload(overrides: Partial<RemoteDeskPayload> = {}): RemoteDeskPayload {
  return {
    computer: "studio-arch",
    version: "3.25.0",
    readOnly: false,
    nudges: ["Keep going.", "Run the test suite."],
    agents: [{ id: "ag-builder", name: "Builder", engine: "claude", workspaceIds: ["ws-core"] }],
    engines: [
      { id: "claude", label: "Claude Code" },
      { id: "codex", label: "Codex" },
    ],
    workspaces: [
      {
        id: "ws-core",
        name: "SecretProject",
        path: "/home/alice/Projects/secret-project",
        folder: "~/Projects/secret-project",
        sessions: [
          {
            ptyId: "pty-42",
            runId: "run-42",
            title: "Claude Code",
            detail: "Waiting on permission prompt",
            state: "waiting",
            startedAt: "2026-12-07T11:50:00.000Z",
            endedAt: null,
            changes: "+18 -4",
            alsoHere: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeSessionDetail(overrides: Partial<RemoteSessionPayload> = {}): RemoteSessionPayload {
  return {
    ptyId: "pty-42",
    runId: "run-42",
    title: "Claude Code",
    detail: "Waiting on permission prompt",
    state: "waiting",
    changes: "+18 -4",
    screen: "Allow running tests with token sk-ant-api03-abcdefghijklmnopqrstuvwx?\n❯ 1. Yes, allow\n  2. No",
    canSend: true,
    stop: "end",
    keys: true,
    choices: [
      { key: "1", label: "Yes, allow" },
      { key: "2", label: "No" },
    ],
    ...overrides,
  };
}

function makeOrchestratorPayload(overrides: Partial<RemoteOrchestratorPayload> = {}): RemoteOrchestratorPayload {
  return {
    engineId: "claude",
    engineReady: true,
    mode: "go",
    thinking: true,
    activity: { kind: "inspect", label: "studio.tail99ab.ts.net" },
    earlier: 0,
    turns: [
      {
        id: "turn-1",
        at: "2026-12-07T11:55:00.000Z",
        from: "you",
        text: "Deploy to studio.tail99ab.ts.net",
      },
      {
        id: "turn-2",
        at: "2026-12-07T11:55:04.000Z",
        from: "vibeforge",
        text: "Ready to run tests in SecretProject.",
        plan: "waiting",
        steps: [
          {
            id: "step-1",
            kind: "start",
            workspaceId: "ws-core",
            engineId: "claude",
            branch: "vibeforge/test",
            target: "",
            asked: "",
            prompt: "Run vitest with token ghp_1234567890abcdefghijklmnop",
            state: "planned",
            error: null,
            ptyId: null,
            openedWorkspaceId: null,
            issue: null,
            live: false,
            runId: null,
          },
        ],
      },
    ],
    planners: [{ id: "claude", label: "Claude Code", available: true }],
    engines: [{ id: "claude", label: "Claude Code", available: true }],
    workspaces: [{ id: "ws-core", name: "/home/alice/Projects/secret-project" }],
    running: [],
    hear: true,
    call: true,
    screen: true,
    ...overrides,
  };
}

afterEach(() => {
  clearQueuedVibyAttachments();
  vi.unstubAllGlobals();
});

describe("Remote rail, routing, and Viby /open + rail settings", () => {
  it("appends Remote and Browser at the end of VIEWS without shifting Ctrl+1..9 shortcuts for existing views", () => {
    expect(VIEWS.slice(9).map((v) => v.view)).toEqual(["remote", "browser"]);
    expect(VIEWS.slice(0, 9).map((v) => v.view)).toEqual([
      "home",
      "agents",
      "code",
      "chat",
      "tasks",
      "routines",
      "skills",
      "runs",
      "orchestrator",
    ]);
    expect(railKey(undefined, "home")).toBe("Ctrl+1");
    expect(railKey(undefined, "orchestrator")).toBe("Ctrl+9");
    expect(railKey(undefined, "remote")).toBeNull();
    expect(railKey(undefined, "browser")).toBeNull();
    expect(railViews(undefined).visible.map((v) => v.view)).toContain("remote");
    expect(railViews(undefined).visible.map((v) => v.view)).toContain("browser");
  });

  it("validates Remote routes and teaches parseRailView about remote / remotescreen / machines", () => {
    expect(isRoute({ view: "remote" })).toBe(true);
    expect(isRoute({ view: "remote", machineId: "rm_studio" })).toBe(true);
    expect(isRoute({ view: "remote", machineId: 123 })).toBe(false);

    for (const alias of ["remote", "Remote", "remotescreen", "remote-screen", "machines", "remote machines"]) {
      expect(parseRailView(alias)).toBe("remote");
      expect(parseRailViewFromCore(alias)).toBe("remote");
    }

    const hideRes = resolveSettingsStep({ target: "rail.hide", prompt: "remotescreen" }, { engines: [] });
    expect(hideRes.issue).toBeNull();
    expect(hideRes.action).toMatchObject({ op: "rail", mode: "hide", views: ["remote"] });
  });
});

describe("Pairing, Sync Tailscale discovery, #pair= single-paste, and Streamer Mode masking", () => {
  it("suggests only unpaired Synced machines advertising a valid Tailscale remoteUrl", () => {
    const syncPeers: SyncMachine[] = [
      {
        id: "DEV-STUDIO-1",
        name: "studio-arch",
        connected: true,
        lastSeen: "",
        remoteUrl: "https://studio-arch.tail99ab.ts.net",
        remoteScreen: true,
      },
      {
        id: "DEV-LAPTOP-2",
        name: "thinkpad-omarchy",
        connected: true,
        lastSeen: "",
        remoteUrl: "https://thinkpad.tail99ab.ts.net",
        remoteScreen: true,
      },
      {
        id: "DEV-NO-URL",
        name: "headless-nas",
        connected: true,
        lastSeen: "",
      },
    ];
    const paired = [makeMachine({ id: "rm_1", syncDeviceId: "DEV-STUDIO-1", url: "https://studio-arch.tail99ab.ts.net" })];
    const suggestions = unpairedSyncSuggestions(syncPeers, paired);
    expect(suggestions.map((s) => s.id)).toEqual(["DEV-LAPTOP-2"]);

    // Also deduplicates by normalized URL even if syncDeviceId was null
    const pairedByUrlOnly = [makeMachine({ id: "rm_2", syncDeviceId: null, url: "https://thinkpad.tail99ab.ts.net/" })];
    expect(unpairedSyncSuggestions(syncPeers, pairedByUrlOnly).map((s) => s.id)).toEqual(["DEV-STUDIO-1"]);
  });

  it("renders empty pairing card with Sync suggestions, single-paste #pair= link state, and Strict Offline block", () => {
    const syncPeers: SyncMachine[] = [
      {
        id: "DEV-LAPTOP-2",
        name: "thinkpad-omarchy",
        connected: true,
        lastSeen: "",
        remoteUrl: "https://thinkpad.tail99ab.ts.net",
        remoteScreen: true,
      },
    ];
    const html = renderToStaticMarkup(
      wrapProviders(<RemoteView initialMachines={[]} initialSyncMachines={syncPeers} initialStrictOffline={false} />),
    );
    expect(html).toContain("No remote machines paired yet");
    expect(html).toContain("Pair a remote machine");
    expect(html).toContain("Synced machines on Tailscale");
    expect(html).toContain("thinkpad-omarchy");
    expect(html).toContain("https://thinkpad.tail99ab.ts.net");
    expect(html).toContain("Use address");

    // Single-paste #pair= link parses cleanly without needing a separate code field
    const link = "https://thinkpad.tail99ab.ts.net/#pair=vf_0123456789abcdef0123456789abcdef";
    expect(parseRemotePairInput(link, "")).toEqual({
      url: "https://thinkpad.tail99ab.ts.net",
      code: "vf_0123456789abcdef0123456789abcdef",
    });

    // Strict Offline Mode shows warning banner and disables pairing submit
    const offlineHtml = renderToStaticMarkup(
      wrapProviders(<RemoteView initialMachines={[]} initialSyncMachines={syncPeers} initialStrictOffline={true} />),
    );
    expect(offlineHtml).toContain("Remote connections are blocked while Strict Offline Mode is on.");
  });

  it("opens on the paired machines, without connecting to one, until one is chosen", () => {
    const machines = [makeMachine({ id: "rm_1", name: "studio-arch" }), makeMachine({ id: "rm_2", name: "thinkpad", state: "waiting", waitingCount: 1 })];
    const html = renderToStaticMarkup(wrapProviders(<RemoteView initialMachines={machines} initialDesk={makeDeskPayload()} initialOrchestrator={makeOrchestratorPayload()} />));
    expect(html).toContain("Choose a computer");
    expect(html).toContain("Paired computers");
    // The one waiting for you comes first, and nothing of either desk is shown yet.
    const overview = html.slice(html.indexOf("Paired computers"));
    expect(overview.indexOf("thinkpad")).toBeLessThan(overview.indexOf("studio-arch"));
    expect(html).not.toContain("remote-workspace");
    expect(html).not.toContain("SecretProject");
    expect(html).not.toContain('aria-selected="true"');

    const masked = renderToStaticMarkup(wrapProviders(<RemoteView initialMachines={machines} />, true));
    expect(masked).not.toContain("studio-arch");
    expect(masked).not.toContain("thinkpad");
  });

  it("masks machine names, .ts.net URLs, workspace paths, and terminal/Viby secrets in Streamer Mode with zero hover-reveal CSS", () => {
    expect(maskMachineName("studio-arch")).toBe("••••••");
    const machine = makeMachine();
    const desk = makeDeskPayload();
    const orch = makeOrchestratorPayload();

    const visibleHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteView
          route={{ view: "remote", machineId: machine.id }}
          initialMachines={[machine]}
          initialDesk={desk}
          initialOrchestrator={orch}
        />,
        false,
      ),
    );
    expect(visibleHtml).toContain("studio-arch");
    expect(visibleHtml).toContain("SecretProject");

    const maskedHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteView
          route={{ view: "remote", machineId: machine.id }}
          initialMachines={[machine]}
          initialDesk={desk}
          initialOrchestrator={orch}
        />,
        true,
      ),
    );
    expect(maskedHtml).toContain("privacy-pill");
    expect(maskedHtml).toContain("privacy-masked");
    expect(maskedHtml).not.toContain("studio-arch");
    expect(maskedHtml).not.toContain("tail99ab.ts.net");
    expect(maskedHtml).not.toContain("SecretProject");
    expect(maskedHtml).not.toContain("secret-project");
    expect(maskedHtml).not.toContain("alice");

    // Also verify Streamer Mode inside RemoteSideDrawer for both expanded terminal tail and Remote Viby turns
    const maskedSessionsHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteSideDrawer
          machine={machine}
          open={true}
          tab="sessions"
          onTabChange={() => undefined}
          strictOffline={false}
          vibyAttachments={[]}
          onChangeVibyAttachments={() => undefined}
          initialDesk={desk}
          initialExpandedPtyId="pty-42"
          initialSessionDetail={makeSessionDetail()}
        />,
        true,
      ),
    );
    expect(maskedSessionsHtml).not.toContain("sk-ant-api03");
    expect(maskedSessionsHtml).toContain("[REDACTED]");

    const maskedVibyHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteSideDrawer
          machine={machine}
          open={true}
          tab="viby"
          onTabChange={() => undefined}
          strictOffline={false}
          vibyAttachments={[]}
          onChangeVibyAttachments={() => undefined}
          initialOrchestrator={orch}
        />,
        true,
      ),
    );
    expect(maskedVibyHtml).not.toContain("studio.tail99ab.ts.net");
    expect(maskedVibyHtml).not.toContain("ghp_1234567890");
    expect(maskedVibyHtml).toContain("••••••••.ts.net");
    expect(maskedVibyHtml).toContain("[REDACTED]");

    const css = fs.readFileSync("src/ui/styles/remote.css", "utf8");
    expect(css).not.toMatch(/\.privacy-masked[^}]*:hover/);
  });
});

describe("RemoteCanvas binary opcodes, coordinate/button mapping, WM sticky Super, workspaces, and Snap -> Viby", () => {
  it("unpacks packed binary screen opcodes (Resize, Fill, Copy, RGBA, JPEG) and paints them strictly in order", async () => {
    const events: string[] = [];
    const state = { fillStyle: "" };
    const mockCtx = {
      get fillStyle() {
        return state.fillStyle;
      },
      set fillStyle(val: string) {
        state.fillStyle = val;
      },
      fillRect(x: number, y: number, w: number, h: number) {
        events.push(`fill:${state.fillStyle}@${x},${y},${w}x${h}`);
      },
      drawImage(src: unknown, ...rest: number[]) {
        if (src === mockBacking) {
          events.push(`copy:${rest.join(",")}`);
        } else {
          events.push(`jpeg:${(src as { tag: string }).tag}@${rest.join(",")}`);
        }
      },
      putImageData(img: ImageData, x: number, y: number) {
        events.push(`rgba:${img.width}x${img.height}@${x},${y}:[${Array.from(img.data).join(",")}]`);
      },
    } as unknown as CanvasRenderingContext2D;

    const mockBacking = {
      width: 1,
      height: 1,
      toDataURL: () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    } as unknown as HTMLCanvasElement;

    vi.stubGlobal("createImageBitmap", async () => ({
      tag: "decoded-bitmap",
      close: () => events.push("bitmap:closed"),
    }));

    // 0x01 Resize 1920x1080
    const opResize = new Uint8Array(5);
    opResize[0] = SCREEN_OP_RESIZE;
    new DataView(opResize.buffer).setUint16(1, 1920, false);
    new DataView(opResize.buffer).setUint16(3, 1080, false);

    // 0x03 Fill (10, 20, 100x50) rgb(255, 107, 53)
    const opFill = new Uint8Array(12);
    opFill[0] = SCREEN_OP_FILL;
    const fillDv = new DataView(opFill.buffer);
    fillDv.setUint16(1, 10, false);
    fillDv.setUint16(3, 20, false);
    fillDv.setUint16(5, 100, false);
    fillDv.setUint16(7, 50, false);
    opFill[9] = 255;
    opFill[10] = 107;
    opFill[11] = 53;

    // 0x04 Copy (dst 200,300 64x32 from src 0,0)
    const opCopy = new Uint8Array(13);
    opCopy[0] = SCREEN_OP_COPY;
    const copyDv = new DataView(opCopy.buffer);
    copyDv.setUint16(1, 200, false);
    copyDv.setUint16(3, 300, false);
    copyDv.setUint16(5, 64, false);
    copyDv.setUint16(7, 32, false);
    copyDv.setUint16(9, 0, false);
    copyDv.setUint16(11, 0, false);

    // 0x05 RGBA 1x1 pixel at (5, 6)
    const opRgba = new Uint8Array(9 + 4);
    opRgba[0] = SCREEN_OP_RGBA;
    const rgbaDv = new DataView(opRgba.buffer);
    rgbaDv.setUint16(1, 5, false);
    rgbaDv.setUint16(3, 6, false);
    rgbaDv.setUint16(5, 1, false);
    rgbaDv.setUint16(7, 1, false);
    opRgba.set([12, 34, 56, 255], 9);

    // 0x02 JPEG tile at (40, 80)
    const opJpeg = new Uint8Array(9 + 4);
    opJpeg[0] = SCREEN_OP_JPEG;
    const jpegDv = new DataView(opJpeg.buffer);
    jpegDv.setUint16(1, 40, false);
    jpegDv.setUint16(3, 80, false);
    jpegDv.setUint16(5, 32, false);
    jpegDv.setUint16(7, 32, false);
    opJpeg.set([0xff, 0xd8, 0xff, 0xd9], 9);

    const packed = packScreenOps([opResize, opFill, opCopy, opRgba, opJpeg]);
    const unpacked = unpackScreenOps(packed);
    expect(unpacked).toHaveLength(5);

    let resized: { w: number; h: number } | null = null;
    for (const op of unpacked) {
      await applyScreenOp(mockBacking, mockCtx, op, (w, h) => {
        resized = { w, h };
      });
    }

    expect(resized).toEqual({ w: 1920, h: 1080 });
    expect(mockBacking.width).toBe(1920);
    expect(mockBacking.height).toBe(1080);
    expect(events).toEqual([
      "fill:rgb(255,107,53)@10,20,100x50",
      "copy:0,0,64,32,200,300,64,32",
      "rgba:1x1@5,6:[12,34,56,255]",
      "jpeg:decoded-bitmap@40,80",
      "bitmap:closed",
    ]);

    expect(captureCanvasPng(mockBacking, 1920, 1080)).toContain("data:image/png");
  });

  it("maps letterboxed Fit coordinates and converts DOM mouse buttons to RFB bitmasks", () => {
    // 1920x1080 desktop letterboxed inside a 960x640 stage -> scale=0.5, drawn=960x540, offX=0, offY=50
    const tf = computeCanvasTransform(960, 640, 1920, 1080, "fit", 1, 0, 0);
    expect(tf).toEqual({ scale: 0.5, offX: 0, offY: 50 });

    const rect = { left: 100, top: 20, width: 960, height: 640 };
    // Center of stage: clientX = 100 + 480, clientY = 20 + 50 + 270 -> remote (960, 540)
    expect(clientToDesktopCoords(580, 340, rect, 1920, 1080, tf)).toEqual({ x: 960, y: 540 });
    // Above top letterbox clamps to y=0; past right edge clamps to x=1919
    expect(clientToDesktopCoords(5000, 25, rect, 1920, 1080, tf)).toEqual({ x: 1919, y: 0 });

    expect(rfbButtonForPointerButton(0)).toBe(SCREEN_BTN_LEFT);
    expect(rfbButtonForPointerButton(1)).toBe(SCREEN_BTN_MIDDLE);
    expect(rfbButtonForPointerButton(2)).toBe(SCREEN_BTN_RIGHT);
    // DOM buttons bitmask: 1=left, 2=right, 4=middle -> RFB: 1=left, 2=middle, 4=right
    expect(rfbMaskFromDomButtons(1 | 2)).toBe(SCREEN_BTN_LEFT | SCREEN_BTN_RIGHT);
    expect(rfbMaskFromDomButtons(4)).toBe(SCREEN_BTN_MIDDLE);
  });

  it("handles WM sticky Super latch ('once'), double-click lock ('locked'), key chords, and Esc release", () => {
    const sent: Array<[boolean, number]> = [];
    const kb = new StickyKeyboardController((down, sym) => sent.push([down, sym]));

    // 1. Single-click Super latches "once" and presses SUPER_L down immediately
    expect(kb.clickMod("superKey").superKey).toBe("once");
    expect(sent).toEqual([[true, KEY.SUPER_L]]);

    // 2. Pressing & releasing 'w' sends Super+w and automatically releases the "once" Super modifier
    kb.keyDown({ key: "w", code: "KeyW" });
    kb.keyUp({ key: "w", code: "KeyW" });
    expect(kb.mods.superKey).toBe("off");
    expect(sent).toEqual([
      [true, KEY.SUPER_L],
      [true, 0x77],
      [false, 0x77],
      [false, KEY.SUPER_L],
    ]);

    // 3. Double-click locks Super across multiple workspace chord keys until clicked off
    sent.length = 0;
    expect(kb.doubleClickMod("superKey").superKey).toBe("locked");
    kb.keyDown({ key: "1", code: "Digit1" });
    kb.keyUp({ key: "1", code: "Digit1" });
    kb.keyDown({ key: "2", code: "Digit2" });
    kb.keyUp({ key: "2", code: "Digit2" });
    expect(kb.mods.superKey).toBe("locked");
    expect(kb.clickMod("superKey").superKey).toBe("off");
    expect(sent).toEqual([
      [true, KEY.SUPER_L],
      [true, 0x31],
      [false, 0x31],
      [true, 0x32],
      [false, 0x32],
      [false, KEY.SUPER_L],
    ]);

    // 4. Esc button taps Escape and clears any latched "once" modifier
    sent.length = 0;
    kb.clickMod("alt");
    kb.sendEscape();
    expect(kb.mods.alt).toBe("off");
    expect(sent).toEqual([
      [true, KEY.ALT_L],
      [true, KEY.ESCAPE],
      [false, KEY.ESCAPE],
      [false, KEY.ALT_L],
    ]);
  });

  it("releases the exact keysym pressed on keydown when Shift/AltGr releases before the letter key", () => {
    const sent: Array<[boolean, number]> = [];
    const kb = new StickyKeyboardController((down, sym) => sent.push([down, sym]));

    // Hold Shift, press A (0x41), auto-repeat A, release Shift, then release physical KeyA (event.key is now 'a')
    kb.keyDown({ key: "Shift", code: "ShiftLeft", location: 1 });
    kb.keyDown({ key: "A", code: "KeyA" });
    kb.keyDown({ key: "A", code: "KeyA", repeat: true });
    kb.keyUp({ key: "Shift", code: "ShiftLeft", location: 1 });
    kb.keyUp({ key: "a", code: "KeyA" });

    expect(kb.pressed.size).toBe(0);
    expect(sent).toEqual([
      [true, KEY.SHIFT_L],
      [true, 0x41],
      [true, 0x41],
      [false, KEY.SHIFT_L],
      // Must release 0x41 ('A'), never 0x61 ('a')!
      [false, 0x41],
    ]);

    // If a non-repeat keydown arrives on the same physical code with a new keysym after a missed keyup,
    // it cleanly releases the prior keysym first before sending the new one.
    sent.length = 0;
    kb.keyDown({ key: "A", code: "KeyA" });
    kb.keyDown({ key: "a", code: "KeyA" });
    kb.keyUp({ key: "a", code: "KeyA" });
    expect(kb.pressed.size).toBe(0);
    expect(sent).toEqual([
      [true, 0x41],
      [false, 0x41],
      [true, 0x61],
      [false, 0x61],
    ]);
  });

  it("releases all held physical keys and sticky modifiers on blur / visibilitychange / teardown", () => {
    const sent: Array<[boolean, number]> = [];
    const kb = new StickyKeyboardController((down, sym) => sent.push([down, sym]));

    // Simulate local Alt+Tab or Super chord stealing focus mid-press while Ctrl is sticky-locked
    kb.doubleClickMod("ctrl");
    kb.keyDown({ key: "Super", code: "MetaLeft", location: 1 });
    kb.keyDown({ key: "Alt", code: "AltLeft", location: 1 });
    kb.keyDown({ key: "j", code: "KeyJ" });
    expect(kb.pressed.size).toBe(3);

    // Stage blur into WM bar releases all physical keys in reverse order while keeping WM bar sticky state
    sent.length = 0;
    kb.releasePhysicalKeys(true);
    expect(kb.pressed.size).toBe(0);
    expect(kb.mods.ctrl).toBe("locked");
    expect(sent).toEqual([
      [false, 0x6a],
      [false, KEY.ALT_L],
      [false, KEY.SUPER_L],
    ]);

    // Full window blur / visibilitychange / session cleanup releases both physical keys and sticky mods
    kb.keyDown({ key: "Alt", code: "AltLeft", location: 1 });
    sent.length = 0;
    kb.releaseAll(true);
    expect(kb.pressed.size).toBe(0);
    expect(kb.mods).toEqual({ superKey: "off", alt: "off", ctrl: "off", shift: "off" });
    expect(sent).toEqual([
      [false, KEY.ALT_L],
      [false, KEY.CTRL_L],
    ]);
  });

  it("renders WM bar, monitor & Hyprland workspace pills, Read-Only guard, Screen Off card, and Locked card", () => {
    const machine = makeMachine();
    const info = makeScreenInfo();

    const liveHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteCanvas
          machine={machine}
          strictOffline={false}
          onSnapLocal={() => undefined}
          onSnapRemote={() => undefined}
          initialPhase="connected"
          initialInfo={info}
          initialDesktopSize={{ width: 2560, height: 1440 }}
          initialMods={{ superKey: "locked", alt: "off", ctrl: "once", shift: "off" }}
        />,
      ),
    );
    expect(liveHtml).toContain("2560×1440");
    expect(liveHtml).toContain("WM keys");
    expect(liveHtml).toContain('data-mod="superKey"');
    expect(liveHtml).toContain('data-mod-state="locked"');
    expect(liveHtml).toContain('data-mod="ctrl"');
    expect(liveHtml).toContain('data-mod-state="once"');
    expect(liveHtml).toContain("DP-1 (2560×1440)");
    expect(liveHtml).toContain("HDMI-A-1 (1920×1080)");
    expect(liveHtml).toContain("Workspaces");
    expect(liveHtml).toContain("Focus VibeForge");
    expect(liveHtml).toContain("Snap → Viby");
    expect(liveHtml).toContain("Power");

    // Read-only mode hides WM modifier keys, Focus VibeForge, and Power controls
    const roHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteCanvas
          machine={makeMachine({ readOnly: true })}
          strictOffline={false}
          onSnapLocal={() => undefined}
          onSnapRemote={() => undefined}
          initialPhase="connected"
          initialInfo={makeScreenInfo({ readOnly: true })}
          initialDesktopSize={{ width: 1920, height: 1080 }}
        />,
      ),
    );
    expect(roHtml).toContain("Read-only");
    expect(roHtml).not.toContain("WM keys");
    expect(roHtml).not.toContain("Focus VibeForge");
    expect(roHtml).not.toContain(">Power<");

    // Screen-off fallback
    const offHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteCanvas
          machine={machine}
          strictOffline={false}
          onSnapLocal={() => undefined}
          onSnapRemote={() => undefined}
          initialPhase="screen-off"
        />,
      ),
    );
    expect(offHtml).toContain("Remote screen is off on studio-arch");
    expect(offHtml).toContain("Settings → Phone &amp; remote");
    expect(offHtml).toContain("Reconnect");

    // Locked fallback
    const lockedHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteCanvas
          machine={makeMachine({ state: "locked" })}
          strictOffline={false}
          onSnapLocal={() => undefined}
          onSnapRemote={() => undefined}
        />,
      ),
    );
    expect(lockedHtml).toContain("VibeForge is locked on studio-arch.");
  });

  it("attaches Snap -> Local Viby screenshots into VibyComposer and Snap -> Remote Viby into RemoteSideDrawer", () => {
    const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    expect(hasQueuedVibyAttachments()).toBe(false);
    queueVibyAttachment(samplePng);
    expect(hasQueuedVibyAttachments()).toBe(true);

    const localComposerHtml = renderToStaticMarkup(
      wrapProviders(
        <VibyComposer
          placeholder="Ask Viby…"
          sendLabel="Send"
          voiceLabel="Viby"
          draftKey="test-orch"
          onSend={async () => true}
        />,
      ),
    );
    expect(localComposerHtml).toContain("viby-image-strip");
    expect(localComposerHtml).toContain(samplePng);

    const remoteDrawerHtml = renderToStaticMarkup(
      wrapProviders(
        <RemoteSideDrawer
          machine={makeMachine()}
          open={true}
          tab="viby"
          onTabChange={() => undefined}
          strictOffline={false}
          vibyAttachments={[samplePng]}
          onChangeVibyAttachments={() => undefined}
          initialOrchestrator={makeOrchestratorPayload({ thinking: false })}
        />,
      ),
    );
    expect(remoteDrawerHtml).toContain("remote-viby-thumbs");
    expect(remoteDrawerHtml).toContain(samplePng);
    expect(remoteDrawerHtml).toContain("remote-viby-thumb-clear");
  });
});

describe("RemoteSideDrawer (Sessions & Remote Viby), Viby RemoteButton, and CompanionCard", () => {
  it("renders Sessions drawer with terminal tail, CLI choices, key strip, Stop, nudges, and Start session launcher", () => {
    const machine = makeMachine();
    const desk = makeDeskPayload();
    const detail = makeSessionDetail();

    const html = renderToStaticMarkup(
      wrapProviders(
        <RemoteSideDrawer
          machine={machine}
          open={true}
          tab="sessions"
          onTabChange={() => undefined}
          strictOffline={false}
          vibyAttachments={[]}
          onChangeVibyAttachments={() => undefined}
          initialDesk={desk}
          initialExpandedPtyId="pty-42"
          initialSessionDetail={detail}
          initialLauncherOpen={true}
        />,
      ),
    );
    expect(html).toContain("Start session");
    expect(html).toContain("Builder");
    expect(html).toContain("Claude Code");
    expect(html).toContain("1. Yes, allow");
    expect(html).toContain("2. No");
    expect(html).toContain(">Enter<");
    expect(html).toContain(">Esc<");
    expect(html).toContain("Stop session");
    expect(html).toContain("Keep going.");
  });

  it("renders Remote Viby turns, waiting plan Go/Cancel buttons, live thinking line, and New thread", () => {
    const html = renderToStaticMarkup(
      wrapProviders(
        <RemoteSideDrawer
          machine={makeMachine()}
          open={true}
          tab="viby"
          onTabChange={() => undefined}
          strictOffline={false}
          vibyAttachments={[]}
          onChangeVibyAttachments={() => undefined}
          initialOrchestrator={makeOrchestratorPayload()}
        />,
      ),
    );
    expect(html).toContain("Ready to run tests in SecretProject.");
    expect(html).toContain(">Go<");
    expect(html).toContain("Cancel plan");
    expect(html).toContain("New thread");
    expect(html).toContain("studio-arch&#x27;s Viby is thinking…");
  });

  it("shows the whole question and the whole answer before Go, when a plan there answers a CLI", () => {
    const { turns } = makeOrchestratorPayload();
    const [question, answer] = ["May I drop the old orders table?", "Yes, drop the table, and then push straight to main."];
    const drawn = (question: string, streaming: boolean) => {
      const steps = turns[1].steps!.map((step) => ({ ...step, kind: "talk" as const, action: "answer", workspaceId: "", asked: "Codex · shop", prompt: answer, question }));
      const html = renderToStaticMarkup(
        wrapProviders(
          <RemoteSideDrawer
            machine={makeMachine()}
            open={true}
            tab="viby"
            onTabChange={() => undefined}
            strictOffline={false}
            vibyAttachments={[]}
            onChangeVibyAttachments={() => undefined}
            initialOrchestrator={makeOrchestratorPayload({ turns: [turns[0], { ...turns[1], steps }] })}
          />,
          streaming,
        ),
      );
      return html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
    };
    expect(drawn(question, false)).toContain(`|Answer · Codex · shop|Question|${question}|Answer|${answer}|Go|`);
    expect(drawn(`${question} It is on 192.168.1.20.`, true)).toContain(`|Answer · Codex|Question|${question} It is on •••.•••.•••.•••.|Answer|${answer}|Go|`);
  });

  it("renders Viby RemoteButton header chip", () => {
    const html = renderToStaticMarkup(wrapProviders(<RemoteButton />));
    expect(html).toContain("remote-open-pill");
    expect(html).toContain("Remote");
  });

  it("renders CompanionCard Copy pairing link, desktop vs phone device icons, and Streamer Mode masking", () => {
    expect(isDesktopCompanionDevice("VibeForge (workstation)")).toBe(true);
    expect(isDesktopCompanionDevice("VibeForge desktop")).toBe(true);
    expect(isDesktopCompanionDevice("VibeForge widget (Pixel 9)")).toBe(false);
    expect(isDesktopCompanionDevice("iPhone")).toBe(false);

    const settings = defaultSettings();
    settings.companion = {
      enabled: true,
      port: 4737,
      token: `vf_${"ab".repeat(16)}`,
      nudges: ["Keep going."],
      screen: true,
      devices: [
        { id: "a1b2c3d4", hash: "0".repeat(64), name: "VibeForge (workstation)", addedAt: "2026-12-07T10:00:00.000Z" },
        { id: "e5f6a7b8", hash: "1".repeat(64), name: "iPhone", addedAt: "2026-12-07T11:00:00.000Z" },
      ],
    };
    const status = { listening: true, url: "http://127.0.0.1:4737", error: null };
    const reach = {
      tailscale: "on" as const,
      name: "studio.tail99ab.ts.net",
      url: "https://studio.tail99ab.ts.net",
      funnel: false,
    };
    const screen = { available: true, compositor: "Hyprland", monitors: 2 };

    const normalHtml = renderToStaticMarkup(
      wrapProviders(
        <CompanionCard
          initialSettings={settings}
          initialStatus={status}
          initialReach={reach}
          initialScreen={screen}
        />,
        false,
      ),
    );
    expect(normalHtml).toContain("Copy pairing link");
    expect(normalHtml).toContain("Paired devices");
    expect(normalHtml).toContain('data-device-kind="desktop"');
    expect(normalHtml).toContain('data-device-kind="phone"');
    expect(normalHtml).toContain("VibeForge (workstation)");
    expect(normalHtml).toContain("iPhone");

    const maskedHtml = renderToStaticMarkup(
      wrapProviders(
        <CompanionCard
          initialSettings={settings}
          initialStatus={status}
          initialReach={reach}
          initialScreen={screen}
        />,
        true,
      ),
    );
    expect(maskedHtml).not.toContain("studio.tail99ab.ts.net");
    expect(maskedHtml).toContain("https://••••••••.ts.net");
    expect(maskedHtml).not.toContain("workstation");
    expect(maskedHtml).toContain("VibeForge (••••)");
  });
});
