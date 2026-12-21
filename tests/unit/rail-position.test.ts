import { describe, expect, it } from "vitest";
import { resolvePlan, resolveSettingsStep, type PlanContext } from "../../src/core/orchestrator.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { parseRailView } from "../../src/shared/orchestrator-settings.js";
import { setup } from "./fixtures/service-harness.js";

describe("optional top rail layout", () => {
  it("defaults rail.position to left and normalizes top/invalid values", () => {
    expect(defaultSettings().rail.position).toBe("left");
    const h = setup();
    h.svc.store.writeSettings({ ...defaultSettings(), rail: { order: ["code"], hidden: ["skills"], position: "top" } });
    expect(h.svc.store.readSettings().rail).toEqual({
      order: ["code"],
      hidden: ["skills"],
      position: "top",
    });
    h.svc.store.writeSettings({ ...defaultSettings(), rail: { order: [], hidden: [], position: "bottom" as "left" } });
    expect(h.svc.store.readSettings().rail.position).toBe("left");
  });

  it("merges partial rail patches without clobbering order, hidden, or position", () => {
    const h = setup();
    h.svc.saveSettings({ rail: { order: ["code", "tasks"], hidden: ["skills"], position: "left" } });
    h.svc.saveSettings({ rail: { position: "top" } });
    expect(h.svc.getSettings().rail).toEqual({ order: ["code", "tasks"], hidden: ["skills"], position: "top" });
    h.svc.saveSettings({ rail: { hidden: ["runs"] } });
    expect(h.svc.getSettings().rail).toEqual({ order: ["code", "tasks"], hidden: ["runs"], position: "top" });
  });

  it("parses browser aliases in parseRailView and Viby rail.position settings aliases", async () => {
    expect(parseRailView("browser")).toBe("browser");
    expect(parseRailView("web")).toBe("browser");
    expect(parseRailView("webbrowser")).toBe("browser");

    const h = setup();
    const ctx = await (h.svc.orchestrator as unknown as { buildContext(): Promise<PlanContext> }).buildContext();
    expect(resolveSettingsStep({ target: "rail.position", prompt: "top" }, ctx).action).toEqual({
      op: "rail",
      mode: "position",
      views: [],
      position: "top",
      summary: "Rail position · top",
    });
    expect(resolveSettingsStep({ target: "topRail", prompt: "on" }, ctx).action).toMatchObject({
      op: "rail",
      mode: "position",
      position: "top",
    });
    expect(resolveSettingsStep({ target: "topBar", prompt: "off" }, ctx).action).toMatchObject({
      op: "rail",
      mode: "position",
      position: "left",
    });
    expect(resolveSettingsStep({ target: "rail.position", prompt: "diagonal" }, ctx).issue).toBe("prompt");

    const steps = resolvePlan({ say: "Moving rail", steps: [{ kind: "settings", target: "rail.position", prompt: "top" }] }, ctx);
    expect(steps[0]).toMatchObject({ kind: "settings", target: "rail.position", prompt: "top" });
  });
});
