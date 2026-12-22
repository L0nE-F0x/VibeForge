import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  AppUiDriver, type ComputerDriverOptions, GenericWaylandDriver, HyprlandWaylandDriver, type WebContentsLike, X11Driver,
} from "../../electron/computer-use.js";
import { DesktopOcr, closeDesktopOcr } from "../../electron/desktop-ocr.js";
import { ocrLabels, parsePpmP6, preprocessPpmForOcr, uniqueLabel } from "../../src/core/computer-vision.js";
import { matchName } from "../../src/core/orchestrator.js";
import {
  computerGrantsFor, computerStepIssue, normalizeComputerAction, parseComputerSurface, validateKeyCombo,
} from "../../src/shared/computer-use.js";
import { tempDir } from "./fixtures/service-harness.js";

const click = { action: "click", surface: "desktop", target: "label:Save", prompt: "" } as const;
const options = (): ComputerDriverOptions => ({
  dataRoot: tempDir(), getAppWebContents: () => null, getBrowserWebContents: () => null, uinputWritable: () => false,
});

describe("local label precision", () => {
  it("keeps DOM text literal and recovers OCR lookalikes without changing explicit numbers", () => {
    const label = (label: string, confidence?: number) => ({ label, x: 60, y: 10, confidence });
    expect(() => uniqueLabel([label("Restore")], "Restory")).toThrow("one clear");
    for (const [candidate, target] of [["Project 11", "Project 10"], ["-100", "+100"], ["Issue １０", "Issue １１"], ["Issue ١", "Issue ٢"], ["Reset2", "Reset"]]) {
      expect(() => uniqueLabel([label(candidate, 98)], target)).toThrow("one clear");
    }
    const duplicated = [label("Save", 47), { ...label("Save", 94), y: 120 }];
    expect(() => uniqueLabel(duplicated, "Save")).toThrow("Found 2");
    expect(() => uniqueLabel(duplicated, "Save#1")).toThrow("one clear");
    expect(uniqueLabel(duplicated, "Save#2").y).toBe(120);
    expect(uniqueLabel([label("Pub1ish", 96)], "Publish").x).toBe(60);
    expect(uniqueLabel([label("Rostore", 88)], "Restore").x).toBe(60);
    expect(() => uniqueLabel([label("Rostore", 78)], "Restore")).toThrow("one clear");
    expect(() => uniqueLabel([label("Project 1", 67), label("Project 2", 90)], "Project 1")).toThrow("one clear");
    expect(matchName("project-1", ["project-10"], (x) => [x], true)).toBeNull();
    expect(matchName("version 3.2", ["version 32"], (x) => [x], true)).toBeNull();
    expect(matchName("project 10", ["project-10"], (x) => [x], true)).toBe("project-10");
  });

  it("counts aliases once per planner item and lets exact targets outrank ambiguous prefixes", () => {
    const items = ["Pixel", "Pioneer", "Pipeline", "Pie", "Pi"];
    const names = vi.fn((name: string) => [name, name.toLowerCase()]);
    expect(matchName("pi", items.slice(0, 1), names)).toBeNull();
    names.mockClear();
    expect(matchName("pi", items, names)).toBe("Pi");
    expect(names).toHaveBeenCalledTimes(items.length);
    expect(matchName("Pipe", ["Pipeline", "Pipes", "Pipe"], names)).toBe("Pipe");
    expect(matchName("Repo 2", ["Repo 20 — rev 2"], names, true)).toBeNull();
    expect(matchName("Rename", ["---"], names, true)).toBeNull();
    expect(matchName("Open Issue", ["", "Open Issue"], names)).toBe("Open Issue");
  });

  it("requires the requested anchor even for a single match and never clicks anchor-only text", () => {
    const a = { label: "Delete", x: 100, y: 20 };
    const b = { ...a, y: 80 };
    const row = { label: "Beta", x: 50, y: 80 };
    const near = { near: row.label };
    expect(() => uniqueLabel([a], "Delete", near)).toThrow("one clear");
    expect(() => uniqueLabel([a, row, row], "Delete", near)).toThrow("one clear");
    expect(() => uniqueLabel([a, b, { ...row, y: 50 }], "Delete", near)).toThrow("one clear");
    expect(uniqueLabel([a, b], "Delete", near, [row])).toBe(b);
    expect(() => uniqueLabel([a, b], "Beta", undefined, [row])).toThrow("one clear");
  });

  it("finds whole and decorated sub-phrases, skips separators and preserves uncertainty", () => {
    const row = (words: string[]) => ocrLabels(words.map((text, i) =>
      [5, 1, 1, 1, 1, i, i * 45, 10, 30, 16, 91, text].join("\t")).join("\n"), 1024, 200);
    const labels = row(["File", "Save", "As", "|", "Tools…", "He1p"]);
    expect(uniqueLabel(labels, "Save As")).toMatchObject({ x: 82, y: 18, w: 75 });
    expect(uniqueLabel(labels, "Tools").x).toBe(195);
    expect(uniqueLabel(labels, "Help").label).toBe("He1p");
    expect(() => uniqueLabel(labels, "As Tools")).toThrow("one clear");
    expect(() => uniqueLabel(row(["Edit", "Edit", "View"]), "Edit")).toThrow("Found 2");
    expect(() => uniqueLabel(labels, " ")).toThrow("one clear");
  });

  it("rejects invalid steps before they can fall back to typing into arbitrary focus", () => {
    for (const target of ["id:0", "Search", "label:", "label:ab\ncd", "32,-5"]) {
      expect(computerStepIssue({ action: "type", target, prompt: "text" })).toBe("target");
      expect(computerStepIssue({ action: "scroll", target, prompt: "down" })).toBe("target");
    }
    expect(parseComputerSurface("surface=browser-dock")).toBe("browser");
    for (const options of ["nth=0", "pos=unknown", "near=", "surface=", "surface=broser"]) expect(computerStepIssue({ ...click, options })).toBe("target");
    expect(computerStepIssue({ action: "type", target: "browser", prompt: "hello" })).toBeNull();
    expect(computerGrantsFor("type", "id:1", "browser")).toEqual(["keys", "pointer", "see"]);
    expect(computerGrantsFor("click", "id:1", "app")).toEqual(["pointer", "see"]);
    expect(normalizeComputerAction("constructor")).toBeNull();
    expect(validateKeyCombo("constructor+a")).toBeNull();
    expect(validateKeyCombo("__proto__")).toBeNull();
  });

  it("preserves bilinear interpolation including a one-pixel edge and a CRLF raster boundary", () => {
    const ppm = Buffer.concat([Buffer.from("P6\r\n2 2\r\n255\r\n"), Buffer.from([10, 51, 96, 201].flatMap((v) => [v, v, v]))]);
    expect(parsePpmP6(ppm)?.dataOffset).toBe(ppm.length - 12);
    const image = preprocessPpmForOcr(ppm)!;
    expect([...image.pgm.subarray(-16)]).toEqual([245, 224, 204, 204, 202, 165, 129, 129, 159, 106, 54, 54, 159, 106, 54, 54]);
    const pixel = Buffer.concat([Buffer.from("P6\n1 1\n255\r"), Buffer.from([10, 10, 10])]);
    expect([...preprocessPpmForOcr(pixel)!.pgm.subarray(-4)]).toEqual([245, 245, 245, 245]);
  });
});

describe("Electron action binding", () => {
  async function browser() {
    const button = { tag: "button", label: "Save", x: 120, y: 55, w: 40, h: 20 };
    const dom = { items: [button], vw: 400, vh: 300, truncated: false };
    const sendInputEvent = vi.fn();
    const state = { url: "https://example.test/a", dom };
    const contents: WebContentsLike = {
      getURL: () => state.url,
      capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("fake"), getSize: () => ({ width: 800, height: 600 }) }),
      executeJavaScript: async () => state.dom as never,
      sendInputEvent,
    };
    const driver = new AppUiDriver({ ...options(), getBrowserWebContents: () => contents });
    await driver.screenshot("browser");
    const act = (target = "id:1", check?: () => void) => driver.act({ ...click, surface: "browser", target }, check);
    return { act, state, button, sendInputEvent };
  }

  it("invalidates an index after a changed control, viewport, or navigation in the same WebContents", async () => {
    const { state, act, button, sendInputEvent } = await browser();
    for (const change of [{ label: "Send" }, { tag: "input" }, { y: 100 }]) {
      state.dom.items = [{ ...button, ...change }];
      await expect(act()).rejects.toThrow("fresh screenshot");
    }
    state.dom.items = [button];
    state.dom.vw = 300;
    await expect(act()).rejects.toThrow("fresh screenshot");
    state.dom.vw = 400;
    await expect(act("800,599")).rejects.toThrow("outside");
    state.url += "?next";
    await expect(act()).rejects.toThrow("fresh screenshot");
    await expect(act("400,300")).rejects.toThrow("not open");
    expect(sendInputEvent).not.toHaveBeenCalled();
    await act("label:Save");
    expect(sendInputEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "mouseDown", x: 120, y: 55 }));
  });

  it("won't infer uniqueness from partial results or click through revoked access", async () => {
    const { state, act, sendInputEvent } = await browser();
    state.dom.truncated = true;
    await expect(act("label:Save")).rejects.toThrow("one clear");
    let checked = false;
    await expect(act("id:1", () => {
      if (checked) throw new Error("revoked");
      checked = true;
    })).rejects.toThrow("revoked");
    expect(sendInputEvent).not.toHaveBeenCalled();
  });
});

function desktop(ppm: Buffer, recognize?: (image: Buffer) => Buffer, desktopOcr?: DesktopOcr) {
  const client = { address: "0xabc", title: "Editor", class: "editor", workspace: { name: "1" }, at: [10, 20], size: [820, 520], focusHistoryID: 0 };
  const calls = { captures: 0, ocr: 0, clicks: 0, locale: "en", scale: 1, active: client.address, moves: [] as string[] };
  const driver = new HyprlandWaylandDriver({
    ...options(),
    language: () => calls.locale,
    desktopOcr,
    resizeImageImpl: async () => ({ buffer: Buffer.from("resized"), ext: ".jpg", mediaType: "image/jpeg" }),
    resolveBin: (bin) => bin === "tesseract" ? "/usr/bin/tesseract" : ["hyprctl", "grim", "ydotool"].includes(bin) ? bin : null,
    execFileImpl: async (bin, args) => {
      let stdout = "ok";
      if (args[1] === "monitors") stdout = JSON.stringify([{ name: "DP-1", width: 3840, height: 2160, focused: true, scale: calls.scale }]);
      if (args[1] === "clients") stdout = JSON.stringify([client]);
      if (args[1] === "activewindow") stdout = JSON.stringify({ ...client, address: calls.active });
      if (args[1] === "movecursor") calls.moves.push(args.slice(2).join(" "));
      if (bin === "ydotool") calls.clicks++;
      if (bin === "grim") {
        const png = Buffer.alloc(24);
        png.set([137, 80, 78, 71, 13, 10, 26, 10]);
        png.writeUInt32BE(client.size[0], 16);
        png.writeUInt32BE(client.size[1], 20);
        fs.writeFileSync(args.at(-1)!, png);
      }
      if (bin === "/usr/bin/tesseract") {
        if (args[0] === "--list-langs") stdout = "eng\nfra\n";
        else {
          calls.ocr++;
          stdout = "5\t1\t1\t1\t1\t1\t60\t20\t40\t20\t96\tSave";
        }
      }
      return { stdout, stderr: "" };
    },
    execFileBufferImpl: async (bin, _args, opts) => {
      if (bin === "grim") {
        calls.captures++;
        return { stdout: Buffer.from(ppm), stderr: "" };
      }
      calls.ocr++;
      return { stdout: recognize?.(opts!.input!) ?? Buffer.from("5\t1\t1\t1\t1\t1\t60\t20\t40\t20\t96\tSave"), stderr: "" };
    },
  });
  return { driver, calls, client };
}

it("keeps OCR languages and replies separate, and drops pending frames on shutdown or idle", async () => {
  const children: ReturnType<typeof spawn>[] = [];
  const worker = new DesktopOcr(15_000, lang => {
    const child = spawn(process.execPath, ["-e", `
      process.stdin.on("data", data => {
        if (data.toString() !== "hold") console.log(JSON.stringify(process.argv[1] + ":" + data));
      })`, lang]);
    children.push(child);
    return child;
  });
  try {
    worker.prepare("eng");
    expect(await worker.read(Buffer.from("first"), "eng")).toBe("eng:first");
    worker.prepare("eng");
    expect(await worker.read(Buffer.from("second"), "eng")).toBe("eng:second");
    expect(children).toHaveLength(1);
    worker.prepare("fra+eng");
    expect(await worker.read(Buffer.from("wrong"), "eng")).toBeNull();
    expect(await worker.read(Buffer.from("é"), "fra+eng")).toBe("fra+eng:é");
    const pending = worker.read(Buffer.from("hold"), "fra+eng");
    expect(await worker.read(Buffer.from("busy"), "fra+eng")).toBeNull();
    closeDesktopOcr();
    expect(await pending).toBeNull();
    expect(children.every(child => child.killed)).toBe(true);
    vi.useFakeTimers();
    worker.prepare("eng");
    vi.advanceTimersByTime(15_000);
    expect(children.at(-1)?.killed).toBe(true);
  } finally {
    vi.useRealTimers();
    worker.close();
  }
});

it("falls back on the same capture after a worker failure, without reusing the bad worker", async () => {
  const start = vi.fn(() => spawn(process.execPath, ["-e", 'process.stdin.once("data", () => console.log("broken"))']));
  const worker = new DesktopOcr(15_000, start);
  const ppm = Buffer.concat([Buffer.from("P6\n820 520\n255\n"), Buffer.alloc(820 * 520 * 3, 33)]);
  const { driver, calls } = desktop(ppm, undefined, worker);
  try {
    await driver.act(click);
    await driver.newSession!().act(click);
    expect(calls).toMatchObject({ captures: 2, clicks: 2, ocr: 2 });
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    worker.close();
  }
});

it("reuses recognition only for identical fresh frames and rechecks geometry, focus and cancellation", async () => {
  const ppm = Buffer.concat([Buffer.from("P6\n820 520\n255\n"), Buffer.alloc(820 * 520 * 3, 33)]);
  const { driver, calls, client } = desktop(ppm);
  await driver.act(click);
  client.at[0] += 100;
  await driver.act(click);
  expect(calls).toMatchObject({ captures: 2, ocr: 1, clicks: 2, moves: ["50 35", "150 35"] });
  ppm[ppm.length - 1]++;
  await driver.act(click);
  calls.locale = "fr";
  await driver.act(click);
  await driver.newSession!().act(click);
  expect(calls).toMatchObject({ captures: 5, ocr: 4, clicks: 5 });
  await expect(driver.act({ ...click, target: "id:1" })).rejects.toThrow("fresh screenshot");
  calls.active = "0xdef";
  await expect(driver.act(click)).rejects.toThrow("window changed");
  await expect(driver.act(click, () => { if (calls.captures === 7) throw new Error("cancelled"); })).rejects.toThrow("cancelled");
  expect(calls).toMatchObject({ captures: 7, ocr: 4, clicks: 5 });
});

it("keeps the visible screenshot scale across a private lookup and detects monitor changes during OCR", async () => {
  const ppm = Buffer.concat([Buffer.from("P6\n3136 104\n255\n"), Buffer.alloc(3136 * 104 * 3, 231)]);
  const { driver, calls, client } = desktop(ppm);
  client.size = [3136, 104];
  const shot = await driver.screenshot({ target: "0xABC" });
  expect(shot).toMatchObject({ width: 1568, height: 52 });
  await driver.screenshot({ target: "0xabc" });
  expect(calls.ocr).toBe(1);
  await driver.act(click);
  await driver.act({ ...click, target: "784,26" });
  expect(calls.moves).toEqual(["90 50", "1578 72"]);
  await expect(driver.act({ ...click, target: "id:1" })).rejects.toThrow("fresh screenshot");

  const changing = desktop(ppm, () => {
    changing.calls.scale = 2;
    return Buffer.from("5\t1\t1\t1\t1\t1\t60\t20\t40\t20\t96\tSave");
  });
  await expect(changing.driver.act(click)).rejects.toThrow("window changed");
  expect(changing.calls.moves).toEqual([]);
});

it("anchors X11 scroll and type to the captured window and rechecks between keys", async () => {
  const input: string[] = [];
  let active = "22";
  let x = 10;
  let moving = false;
  const driver = new X11Driver({
    ...options(), resolveBin: (name) => name,
    execFileImpl: async (bin, args) => {
      let stdout = "";
      if (args[0] === "getactivewindow" || args[0] === "getwindowgeometry") {
        stdout = args.length === 1 ? active : `WINDOW=${active}\nX=${x}\nY=60\nWIDTH=300\nHEIGHT=400`;
      } else if (args[0] === "search") stdout = "22";
      else if (args[0] === "getwindowname") stdout = "Editor";
      else if (bin === "import") fs.writeFileSync(args.at(-1)!, "stub");
      else if (bin === "tesseract") stdout = "5\t1\t1\t1\t1\t1\t60\t20\t40\t20\t96\tSave";
      else if (["key", "mousemove", "type", "click"].includes(args[0])) {
        input.push(args.join(" "));
        if (args[0] === "type") active = "23";
        if (args[0] === "mousemove" && moving) x += 120;
      }
      return { stdout, stderr: "" };
    },
  });
  await driver.screenshot({ target: "Editor" });
  await driver.act({ ...click, action: "scroll", target: "id:1", prompt: "up 1" });
  await expect(driver.act({ ...click, target: "300,0" })).rejects.toThrow("outside");
  await expect(driver.act({ ...click, action: "type", target: "75,25", prompt: "demo", options: "submit=true" })).rejects.toThrow("window changed");
  expect(input).toEqual(["mousemove --window 22 80 30", "click --repeat 1 4", "mousemove --window 22 75 25", "click 1", "type --clearmodifiers -- demo"]);
  active = "22";
  moving = true;
  await expect(driver.act({ ...click, target: "50,40" })).rejects.toThrow("window changed");
  expect(input.at(-1)).toBe("mousemove --window 22 50 40");
});

it("applies the requested Wayland field, clear and submit in order, and stops after revocation", async () => {
  const input: string[] = [];
  const driver = new GenericWaylandDriver({
    ...options(), resolveBin: (name) => ["ydotool", "wtype"].includes(name) ? name : null,
    execFileImpl: async (bin, args) => {
      input.push([bin, ...args].join(" "));
      return { stdout: "", stderr: "" };
    },
  });
  const type = { ...click, action: "type", target: "20,40", prompt: "demo", options: "clear=true,submit=true" } as const;
  await driver.act(type);
  expect(input).toEqual(["ydotool mousemove -a -x 20 -y 40", "ydotool click 0xC0", "wtype -s 10 -M ctrl -k a -m ctrl", "wtype -s 10 -k BackSpace", "wtype -s 10 -d 12 -- demo", "wtype -s 10 -k Return"]);
  input.length = 0;
  await expect(driver.act(type, () => { if (input.length >= 2) throw new Error("revoked"); })).rejects.toThrow("revoked");
  expect(input).toHaveLength(2);
  await expect(driver.act({ ...type, target: "id:0" })).rejects.toThrow("Unsupported");
  await expect(driver.act({ ...type, target: "id:1" })).rejects.toThrow("fresh screenshot");
  expect(input).toHaveLength(2);
});

if (process.env.VIBY_BENCH) {
  it("measures a dense toolbar and dark small-window preprocessing separately", () => {
    const tsv = Array.from({ length: 200 }, (_, i) => [5, 1, 1, 1, 1, i, i * 30, 20, 25, 20, 99, "Cmd" + i].join("\t")).join("\n");
    const labels = ocrLabels(tsv, 6000, 100);
    const ppm = Buffer.concat([Buffer.from("P6\n820 520\n255\n"), Buffer.alloc(820 * 520 * 3, 31)]);
    for (const [name, fn] of [
      ["toolbar", () => uniqueLabel(labels, "Cmd17").x],
      ["preprocess", () => preprocessPpmForOcr(ppm)!.width],
    ] as const) {
      const times: number[] = [];
      for (let i = 0; i < 35; i++) {
        const start = performance.now();
        const result = fn();
        if (i >= 4) times.push(performance.now() - start);
        expect(result).toBe(name === "toolbar" ? 522 : 1640);
      }
      console.log(name, { medianMs: times.sort((a, b) => a - b)[15], p95Ms: times[29] });
    }
  });
}

if (process.env.VIBY_OCR_BENCH === "1") {
  it("measures repeated lookup with real Tesseract and synthetic Hyprland captures", async () => {
    const ppm = execFileSync("magick", ["-size", "820x520", "xc:#181825", "-fill", "#cdd6f4", "-font", "DejaVu-Sans",
      "-pointsize", "13", "-annotate", "+50+160", "Save draft", "-annotate", "+230+160", "Publish", "-depth", "8", "ppm:-"], { maxBuffer: 2_000_000 });
    const { driver, calls } = desktop(ppm, (input) => execFileSync("tesseract",
      ["stdin", "stdout", "--oem", "1", "-l", "eng", "--psm", "11", "tsv"], { input, env: { ...process.env, OMP_THREAD_LIMIT: "1" } }));
    const times = [[], []] as number[][];
    for (let i = 0; i < 7; i++) {
      const session = driver.newSession!();
      for (const [index, target] of ["label:Save draft", "label:Publish"].entries()) {
        const start = performance.now();
        await session.act({ ...click, target });
        times[index].push(performance.now() - start);
      }
    }
    expect(calls).toMatchObject({ captures: 14, clicks: 14 });
    expect(Number(calls.moves[0].split(" ")[0])).toBeLessThan(200);
    expect(Number(calls.moves[1].split(" ")[0])).toBeGreaterThan(230);
    console.log("first and unchanged-frame lookup", { medianMs: times.map(t => t.sort((a, b) => a - b)[3]), ocr: calls.ocr });
  });
}

if (process.env.VIBY_OCR_BENCH === "1" && DesktopOcr.system()) {
  it("compares cold and warm Tesseract on changing panels in separate Hyprland plans", async () => {
    const panels = [50, 480].map(x => execFileSync("magick", ["-size", "820x520", "xc:#181825", "-fill", "#cdd6f4",
      "-font", "DejaVu-Sans", "-pointsize", "13", "-annotate", "+" + x + "+160", "Save draft",
      "-annotate", "+230+160", "Publish", "-depth", "8", "ppm:-"], { maxBuffer: 2_000_000 }));
    const ppm = Buffer.from(panels[0]);
    const samples: number[][] = [[], []];
    const startup: number[] = [];
    const moves: string[][] = [];
    for (const warm of [false, true]) {
      const worker = warm ? new DesktopOcr() : undefined;
      const { driver, calls } = desktop(ppm, (input) => execFileSync("tesseract",
        ["stdin", "stdout", "--oem", "1", "-l", "eng", "--psm", "11", "tsv"], { input, env: { ...process.env, OMP_THREAD_LIMIT: "1" } }), worker);
      try {
        for (let i = 0; i < 16; i++) {
          panels[i % 2].copy(ppm);
          const start = performance.now();
          await driver.newSession!().act({ ...click, target: "label:Save draft" });
          const elapsed = performance.now() - start;
          if (i === 0) startup.push(elapsed);
          else samples[Number(warm)].push(elapsed);
          expect(Number(calls.moves[i].split(" ")[0]) > 400).toBe(i % 2 === 1);
        }
        expect(calls).toMatchObject({ captures: 16, clicks: 16, ocr: warm ? 0 : 16 });
        moves.push(calls.moves);
      } finally {
        worker?.close();
      }
    }
    expect(moves[0]).toEqual(moves[1]);
    console.log("changing frames, CLI vs worker", { startup, medianMs: samples.map(t => t.sort((a, b) => a - b)[7]), maxMs: samples.map(t => t[14]) });
  });
}
