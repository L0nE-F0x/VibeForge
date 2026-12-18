import { Bot } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Welcome, WelcomeList, WelcomeRow } from "../../src/ui/components/Welcome.js";
import { type Route, loadNav, overviewOf, viewRoute, type ViewName } from "../../src/ui/state.js";

const store = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });
const saved = (route: Route, left: Array<[ViewName, Route]> = []) => store({ "vf.nav": JSON.stringify({ route, left }) });
const AGENT: Route = { view: "agents", agentId: "ada", tab: "memory" };
const RUN: Route = { view: "runs", runId: "r1", filter: "live" };
const TASK: Route = { view: "tasks", taskId: "t1" };

describe("where the window opens", () => {
  it("opens no item on a new start: the same view, on its overview, and every other view too", () => {
    const nav = loadNav(saved(AGENT, [["agents", AGENT], ["runs", RUN], ["tasks", TASK], ["settings", { view: "settings", section: "voice" }]]), store({}));
    expect(nav.route).toEqual({ view: "agents" });
    expect(nav.left).toEqual([
      ["agents", { view: "agents" }],
      ["runs", { view: "runs", filter: "live" }],
      ["tasks", { view: "tasks" }],
      ["settings", { view: "settings", section: "voice" }],
    ]);
  });

  it("keeps the item through a reload and App Lock, which the window outlives", () => {
    const nav = loadNav(saved(AGENT, [["runs", RUN]]), store({ "vf.started": "1" }));
    expect(nav.route).toEqual(AGENT);
    expect(nav.left).toEqual([["runs", RUN]]);
  });

  it("opens Home when nothing usable was saved", () => {
    for (const storage of [store({}), store({ "vf.nav": "{broken" }), store({ "vf.nav": '{"route":{"view":"gone"}}' })]) {
      expect(loadNav(storage, store({})).route).toEqual({ view: "home" });
    }
  });
});

describe("a view's rail button", () => {
  const left = new Map<ViewName, Route>([["agents", AGENT], ["tasks", TASK], ["runs", RUN]]);

  it("goes back to what was open there, from another view", () => {
    expect(viewRoute("agents", { view: "home" }, left)).toEqual(AGENT);
    expect(viewRoute("skills", { view: "home" }, left)).toEqual({ view: "skills" });
  });

  it("goes to the overview from inside the view, and stays there when pressed again", () => {
    expect(viewRoute("agents", AGENT, left)).toEqual({ view: "agents" });
    expect(viewRoute("tasks", TASK, left)).toEqual({ view: "tasks" });
    expect(viewRoute("runs", RUN, left)).toEqual({ view: "runs", filter: "live" });
    const overview: Route = { view: "agents" };
    expect(viewRoute("agents", overview, left)).toBe(overview);
    // Remote too: its machines' list, not the first one's screen.
    expect(viewRoute("remote", { view: "remote", machineId: "rm_1" }, left)).toEqual({ view: "remote" });
    expect(loadNav(saved({ view: "remote", machineId: "rm_1" }), store({})).route).toEqual({ view: "remote" });
  });

  it("leaves views without a list alone", () => {
    const settings: Route = { view: "settings", section: "voice" };
    expect(overviewOf(settings)).toBe(settings);
    expect(viewRoute("settings", settings, new Map([["settings", settings]]))).toEqual(settings);
  });
});

describe("the welcome screen", () => {
  const row = (name: string) => <WelcomeRow key={name} icon={null} title={name} meta={`${name}'s meta`} onClick={() => undefined} />;

  it("names its region after its title and each list after its heading", () => {
    const html = renderToStaticMarkup(
      <Welcome icon={Bot} title="Work with an agent" body="What agents are for" actions={<button type="button">New agent</button>}>
        <WelcomeList title="Waiting for you" items={["Ada"]} row={row} />
      </Welcome>,
    );
    const region = /<section class="welcome" aria-labelledby="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`<h2 id="${region}">Work with an agent</h2>`);
    const group = /role="group" aria-labelledby="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`id="${group}">Waiting for you</h3>`);
    expect(html).toContain("New agent");
    expect(html).toMatch(/<button type="button" class="run-row">.*Ada/);
  });

  it("leaves a list out when it has nothing, and counts the ones it doesn't show", () => {
    expect(renderToStaticMarkup(<WelcomeList title="Up next" items={[]} row={row} />)).toBe("");
    const html = renderToStaticMarkup(<WelcomeList title="Up next" items={["a1", "b2", "c3", "d4", "e5"]} row={row} />);
    expect(html).toContain('<span class="count">5</span>');
    expect(html).toContain("c3");
    expect(html).not.toContain("d4");
    expect(renderToStaticMarkup(<WelcomeList title="Up next" items={["a1"]} row={row} />)).not.toContain("count");
  });
});
