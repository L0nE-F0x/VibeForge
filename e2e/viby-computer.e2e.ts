import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("Viby uses the current control label and native Electron input without a planning CLI", async () => {
  const app = await launchApp({
    settings: { orchestrator: { mode: "go" }, computerUse: { on: true, app: { see: true, pointer: true } } },
  });
  await app.go("Viby");
  // Both controls initially have the same visible label. Neither should receive a click.
  await app.eval(`(() => {
    for (const x of [100, 400]) {
      const button = document.createElement("button");
      button.setAttribute("aria-label", "Test panel");
      button.style.cssText = "position:fixed;top:180px;left:" + x + "px;width:160px;height:40px;z-index:1000000";
      button.id = "sample-" + x;
      button.onclick = e => document.body.dataset.clicked = button.id + "-" + e.isTrusted;
      document.body.append(button);
    }
    return true;
  })()`);
  const ask = () => app.call("orchestrator.ask", 'click "Test panel" in VibeForge');
  await ask();
  const state = await app.call<{ turns: Array<{ steps?: Array<{ state: string }> }> }>("orchestrator.get");
  expect(state.turns.at(-1)?.steps?.[0].state).toBe("failed");
  expect(await app.eval("document.body.dataset.clicked || ''")).toBe("");
  await app.eval('document.getElementById("sample-100").disabled = true');
  await ask();
  await app.waitFor('document.body.dataset.clicked === "sample-400-true"', { what: "one real click on the enabled button" });
  await app.call("orchestrator.ask", "click Tasks in VibeForge");
  await app.waitFor('document.querySelector(\'nav.rail button[aria-label="Tasks"]\')?.getAttribute("aria-current") === "page"', { what: "Tasks to open via its rail button" });
  expect(app.pageErrors).toEqual([]);
});

test("Viby resolves nearby plain text and skips covered iframe controls and invisible buttons", async () => {
  const app = await launchApp({
    settings: { orchestrator: { mode: "go" }, computerUse: { on: true, app: { see: true, pointer: true } } },
  });
  await app.go("Viby");
  await app.eval(`(() => {
    const panel = document.createElement("section");
    panel.style.cssText = "position:fixed;left:100px;top:100px;width:550px;height:340px;z-index:1000000;background:white";
    const mark = (name) => (event) => document.body.dataset.clicked = name + "-" + event.isTrusted;
    for (const [i, name] of ["Alpha", "Beta"].entries()) {
      const row = document.createElement("div");
      row.style.cssText = "height:80px;display:flex;align-items:center;gap:20px";
      row.innerHTML = "<span>Row   " + name + "</span><button>Choose entry</button>";
      row.querySelector("button").onclick = mark(name);
      panel.append(row);
    }
    const hidden = document.createElement("div");
    hidden.style.opacity = "0";
    hidden.innerHTML = "<button>Open preview</button>";
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = "<button>Open preview</button>";
    root.querySelector("button").onclick = mark("shadow");
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:absolute;left:230px;top:0;width:200px;height:90px;border:12px solid black";
    const cover = document.createElement("div");
    cover.style.cssText = "position:absolute;left:220px;top:0;width:240px;height:140px;background:white";
    cover.id = "test-cover";
    const row = document.createElement("div");
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", "Open preview");
    row.style.cssText = "width:130px;height:28px";
    row.innerHTML = "<button style='width:100%;height:100%'>Remove row</button>";
    row.firstElementChild.onclick = mark("wrong");
    panel.append(hidden, host, row, frame, cover);
    document.body.append(panel);
    frame.contentDocument.body.innerHTML = "<button>Open preview</button><button style='display:block;width:28px'>Tab</button>";
    frame.contentDocument.querySelectorAll("button")[1].setAttribute("aria-label", "Frame tab");
    frame.contentDocument.querySelectorAll("button")[1].onclick = mark("frame");
    return true;
  })()`);
  const choose = async (name: string, expected: string) => {
    await app.call("orchestrator.ask", "click " + name + " in VibeForge");
    await app.waitFor(`document.body.dataset.clicked === ${JSON.stringify(expected + "-true")}`, { what: "a native click on " + expected });
  };
  await choose('Choose entry near "Row Beta"', "Beta");
  await choose("Open preview", "shadow");
  await app.eval('document.getElementById("test-cover").remove()');
  await choose("Frame tab", "frame");
  expect(app.pageErrors).toEqual([]);
});

test("one Go runs a local sequence against controls as they appear", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "plan" }, computerUse: { on: true, app: { see: true, pointer: true, keys: true } } },
    standins: { claude: { plans: [] } },
  });
  await app.go("Viby");
  await app.waitFor('document.activeElement === document.querySelector(".viby-view textarea")', { what: "Viby's input" });
  await app.eval(`(() => {
    const panel = document.createElement("section");
    panel.style.cssText = "position:fixed;left:120px;top:100px;background:white;z-index:1000000";
    panel.innerHTML = "<button>Show filter</button>";
    panel.firstChild.onclick = event => {
      if (!event.isTrusted) return;
      panel.innerHTML = '<input id="filter-value" aria-label="Filter rows"><button>Use filter</button>';
      panel.lastChild.onclick = e => {
        if (e.isTrusted) document.body.dataset.filtered = panel.firstChild.value;
      };
    };
    document.body.append(panel);
    return true;
  })()`);
  await app.type('click Show filter then type "April" into Filter rows then click Use filter in VibeForge');
  await app.key("Enter");
  await app.waitFor('Boolean(document.querySelector(".viby-confirm"))', { what: "one Go card" });
  expect(await app.eval('Boolean(document.getElementById("filter-value"))')).toBe(false);
  const review = await app.text(".viby-confirm");
  expect(review).toContain("April");
  expect(review).not.toMatch(/high risk|I made it from what I read/i);
  await app.click({ name: "Go", within: ".viby-confirm" });
  await app.waitFor('document.body.dataset.filtered === "April"', { what: "filter applied with a real click" });
  expect(app.standin("claude").calls().filter(c => c.mode === "plan")).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});
