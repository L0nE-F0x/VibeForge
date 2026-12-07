import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { setup } from "./fixtures/service-harness.js";

function localSettings(url: string) {
  return {
    orchestrator: { engine: "claude", mode: "plan" as const, terse: true, model: "", effort: "", projectsFolder: "" },
    local: { enabled: true, active: true, viby: "local" as const, overrideAgents: false, url, model: "bonsai-2.5-27b", vibyModel: "", harness: "opencode" as const },
  };
}

describe("Strict Offline and Viby on a Local AI server", () => {
  it("does not plan on a server that isn't this computer, and says why", async () => {
    const ctx = setup();
    ctx.host.resolveBin = (bin) => (bin === "claude" || bin === "opencode" ? `/usr/bin/${bin}` : null);
    ctx.svc.saveSettings(localSettings("http://192.168.1.50:8080"));
    const asked: string[] = [];
    ctx.svc.orchestrator.localRunner = async (req) => {
      asked.push(req.url);
      return { code: 0, stdout: JSON.stringify({ say: "Hello.", steps: [] }), stderr: "", timedOut: false };
    };

    // Online, the home-network server answers.
    await ctx.svc.orchestratorAsk("hello");
    expect(asked).toEqual(["http://192.168.1.50:8080"]);
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe("Hello.");

    // Strict Offline: nothing is sent there, and the answer names the reason.
    ctx.svc.saveSettings({ security: { strictOffline: true } });
    await ctx.svc.orchestratorAsk("hello again");
    expect(asked).toHaveLength(1);
    const refused = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(refused.problem).toBe("failed");
    expect(refused.detail).toContain("Blocked while Strict Offline Mode is on.");

    // The main process's switch counts as well as the saved setting.
    ctx.svc.saveSettings({ security: { strictOffline: false } });
    ctx.svc.options.host.isStrictOffline = () => true;
    await ctx.svc.orchestratorAsk("and again");
    expect(asked).toHaveLength(1);
    ctx.svc.close();
  });

  it("still plans on a server on this computer while offline", async () => {
    const ctx = setup();
    ctx.host.resolveBin = (bin) => (bin === "claude" || bin === "opencode" ? `/usr/bin/${bin}` : null);
    ctx.svc.saveSettings({ ...localSettings("http://127.0.0.1:8080"), security: { strictOffline: true } });
    const asked: string[] = [];
    ctx.svc.orchestrator.localRunner = async (req) => {
      asked.push(req.url);
      return { code: 0, stdout: JSON.stringify({ say: "Here.", steps: [] }), stderr: "", timedOut: false };
    };
    await ctx.svc.orchestratorAsk("hello");
    expect(asked).toEqual(["http://127.0.0.1:8080"]);
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe("Here.");
    ctx.svc.close();
  });

  it("lists no models from a server that isn't this computer while offline: only the ones already named", async () => {
    // A stand-in server; reached through a name that is not loopback, so it counts as another computer.
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "served-model" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const ctx = setup();
      ctx.svc.saveSettings(localSettings(`http://localhost.localdomain:${port}`));
      ctx.svc.saveSettings({ security: { strictOffline: true } });
      expect(await ctx.svc.orchestratorModels("local")).toEqual(["bonsai-2.5-27b"]);
      expect(hits).toBe(0);

      // On this computer the list is still asked for.
      ctx.svc.saveSettings({ local: { url: `http://127.0.0.1:${port}` } });
      expect(await ctx.svc.orchestratorModels("local")).toContain("served-model");
      expect(hits).toBeGreaterThan(0);
      ctx.svc.close();
    } finally {
      server.close();
    }
  });
});
