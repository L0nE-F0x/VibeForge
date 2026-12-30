// End-to-end verification of VibeForge's integrated File Viewer on the built Electron app:
// real generated PNG/SVG/PDF/WAV/HTML/CSV/JSON/Markdown/STL/binary/protected files, native
// `vibeforge show` CLI command, Viby "show that in the viewer" voice-to-viewer flow, image
// fit/1:1/zoom/rotate/backdrop/filmstrip navigation, draggable width restoration, full-interior
// Expand (preserving top navigation bar and live terminal scrollback/width), and Fullscreen.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** CRC32 table for writing real PNG chunks without external image libraries. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const body = Buffer.concat([tag, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** Generates a real RGBA PNG with a burnt-orange Forge gradient + crisp geometric badge. */
function makePng(width: number, height: number, accent: [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = row + 1 + x * 4;
      const inBox = x > width * 0.25 && x < width * 0.75 && y > height * 0.25 && y < height * 0.75;
      const t = x / Math.max(1, width - 1);
      raw[idx] = inBox ? accent[0] : Math.round(14 + t * 28);
      raw[idx + 1] = inBox ? accent[1] : Math.round(14 + (y / Math.max(1, height - 1)) * 22);
      raw[idx + 2] = inBox ? accent[2] : 22;
      raw[idx + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Generates a real 0.25s 440Hz PCM WAV audio file. */
function makeWav(): Buffer {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * 0.25);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    buf.writeInt16LE(Math.round(s * 12000), 44 + i * 2);
  }
  return buf;
}

/** Generates a valid minimal 1-page PDF file. */
function makePdf(): Buffer {
  const parts = [
    "%PDF-1.4\n",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    "4 0 obj << /Length 55 >> stream\nBT /F1 18 Tf 36 110 Td (VibeForge Viewer PDF) Tj ET\nendstream endobj\n",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let out = parts[0];
  const offsets: number[] = [0];
  for (let i = 1; i < parts.length; i += 1) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += parts[i];
  }
  const xrefAt = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${parts.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer << /Size ${parts.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Generates a real binary STL unit cube (12 triangles). */
function makeCubeStl(): Buffer {
  const faces: Array<[number, number, number][]> = [
    [[0, 0, 1], [1, 0, 1], [1, 1, 1]], [[0, 0, 1], [1, 1, 1], [0, 1, 1]],
    [[0, 0, 0], [0, 1, 0], [1, 1, 0]], [[0, 0, 0], [1, 1, 0], [1, 0, 0]],
    [[0, 1, 0], [0, 1, 1], [1, 1, 1]], [[0, 1, 0], [1, 1, 1], [1, 1, 0]],
    [[0, 0, 0], [1, 0, 0], [1, 0, 1]], [[0, 0, 0], [1, 0, 1], [0, 0, 1]],
    [[1, 0, 0], [1, 1, 0], [1, 1, 1]], [[1, 0, 0], [1, 1, 1], [1, 0, 1]],
    [[0, 0, 0], [0, 0, 1], [0, 1, 1]], [[0, 0, 0], [0, 1, 1], [0, 1, 0]],
  ];
  const buf = Buffer.alloc(84 + faces.length * 50);
  buf.writeUInt32LE(faces.length, 80);
  let off = 84;
  for (const [a, b, c] of faces) {
    buf.writeFloatLE(0, off);
    buf.writeFloatLE(0, off + 4);
    buf.writeFloatLE(0, off + 8);
    buf.writeFloatLE(a[0], off + 12); buf.writeFloatLE(a[1], off + 16); buf.writeFloatLE(a[2], off + 20);
    buf.writeFloatLE(b[0], off + 24); buf.writeFloatLE(b[1], off + 28); buf.writeFloatLE(b[2], off + 32);
    buf.writeFloatLE(c[0], off + 36); buf.writeFloatLE(c[1], off + 40); buf.writeFloatLE(c[2], off + 44);
    off += 50;
  }
  return buf;
}

test("displays generated artifacts via vibeforge show and Viby, supports zoom/expand/fullscreen without disrupting live terminals", { timeout: 120_000 }, async () => {
  const wsDir = fs.mkdtempSync("/tmp/vf-e2e-viewer-");
  tempDirs.push(wsDir);
  const renders = path.join(wsDir, "renders");
  const docs = path.join(wsDir, "docs");
  fs.mkdirSync(renders, { recursive: true });
  fs.mkdirSync(docs, { recursive: true });

  const pngA = path.join(renders, "concept-a.png");
  const pngB = path.join(renders, "concept-b.png");
  const svgFile = path.join(renders, "emblem.svg");
  const pdfFile = path.join(docs, "brief.pdf");
  const wavFile = path.join(docs, "tone.wav");
  const htmlFile = path.join(docs, "card.html");
  const csvFile = path.join(docs, "metrics.csv");
  const jsonFile = path.join(docs, "config.json");
  const stlFile = path.join(renders, "cube.stl");
  const binFile = path.join(docs, "archive.dat");
  const envFile = path.join(wsDir, ".env");

  fs.writeFileSync(pngA, makePng(640, 400, [255, 107, 53]));
  fs.writeFileSync(pngB, makePng(240, 180, [56, 189, 248]));
  fs.writeFileSync(
    svgFile,
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140"><rect width="240" height="140" fill="#121216"/><circle cx="120" cy="70" r="46" fill="#ff6b35"/><script>window.__VF_SVG_XSS=1;</script></svg>',
  );
  fs.writeFileSync(pdfFile, makePdf());
  fs.writeFileSync(wavFile, makeWav());
  fs.writeFileSync(htmlFile, '<html><body><h1>Isolated Card</h1><script>window.__VF_HTML_XSS=1;</script></body></html>');
  fs.writeFileSync(csvFile, "model,latency_ms,status\nNeon,31,pass\nHelium,18,pass\n");
  fs.writeFileSync(jsonFile, '{"viewer":"v1","modes":["docked","expanded","fullscreen"]}');
  fs.writeFileSync(stlFile, makeCubeStl());
  fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
  fs.writeFileSync(envFile, "TOP_SECRET=do_not_expose\n");

  const app = await launchApp({
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }],
  });

  // Switch to top navigation bar to verify the exact layout from the creator's setup.
  await app.call("settings.save", { rail: { position: "top", hidden: [], order: [] } });
  await app.call("workspaces.add", wsDir);

  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: ".code-view" });
  await app.waitFor('Boolean(document.querySelector(".stage .pane.focused"))', { what: "focused Code pane" });

  const ptyId = await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string; kind: string }>>("live.list");
      return live.find((s) => s.kind === "shell")?.ptyId ?? null;
    },
    { what: "Code shell PTY", timeoutMs: 15_000 },
  );
  const term = app.terminal(ptyId);
  await term.waitForText("$", 15_000);

  // Leave a unique sentinel line in the live shell so we can prove Viewer transitions never disrupt it.
  await app.call("pty.write", ptyId, 'echo "TERMINAL_ALIVE_SENTINEL_42"\r');
  await term.waitForText("TERMINAL_ALIVE_SENTINEL_42", 10_000);

  // 1. Agent-facing native CLI: `vibeforge show` with a two-image gallery and custom title.
  await app.call("pty.write", ptyId, 'vibeforge show renders/concept-a.png renders/concept-b.png --title "Hero Renders"\r');
  await term.waitForText("Shown concept-a.png (+1 more in gallery) in VibeForge Viewer", 15_000);

  await app.waitFor(
    'document.querySelector("[data-testid=viewer-image-dims]")?.textContent === "640×400"',
    { what: "concept-a.png loaded via vf-viewer:// with 640x400 dims", timeoutMs: 10_000 },
  );
  expect(await app.text('[data-testid="viewer-pager-count"]')).toBe("1/2");
  expect(await app.eval<string>('document.querySelector(".viewer-image-canvas")?.getAttribute("src") ?? ""')).toMatch(/^vf-viewer:\/\/media\//);
  // Replacing bytes at the same path must refresh a streamed image, even though the token is reused.
  fs.writeFileSync(pngA, makePng(620, 380, [22, 146, 172]));
  await app.waitFor('document.querySelector("[data-testid=viewer-image-dims]")?.textContent === "620×380"', {
    what: "Live refresh of a regenerated image",
  });
  // Image must stay centered inside the stage (even when natural width exceeds the docked panel).
  const centerDelta = await app.eval<number>(`(() => {
    const stage = document.querySelector("[data-testid=viewer-image-stage]").getBoundingClientRect();
    const img = document.querySelector(".viewer-image-canvas").getBoundingClientRect();
    return Math.abs((img.left + img.width / 2) - (stage.left + stage.width / 2));
  })()`);
  expect(centerDelta).toBeLessThanOrEqual(3);

  // Image controls: 1:1, Zoom In, Checkerboard backdrop, Filmstrip Next -> concept-b.png
  await app.click({ name: "1:1", role: "button", within: '[data-testid="viewer-panel"]' });
  expect(await app.eval<string>('document.querySelector("[data-testid=viewer-image-stage]")?.dataset.fitMode')).toBe("actual");
  await app.click({ name: "Zoom in (+)", role: "button", within: '[data-testid="viewer-panel"]' });
  expect(Number(await app.eval<string>('document.querySelector("[data-testid=viewer-image-stage]")?.dataset.zoom'))).toBeGreaterThan(100);
  await app.click({ name: "Cycle backdrop (G)", role: "button", within: '[data-testid="viewer-panel"]' });
  expect(await app.eval<string>('document.querySelector("[data-testid=viewer-image-stage]")?.dataset.backdrop')).toBe("checker");

  await app.click({ name: "Next file (→)", role: "button", within: '[data-testid="viewer-panel"]' });
  await app.waitFor(
    'document.querySelector("[data-testid=viewer-image-dims]")?.textContent === "240×180"',
    { what: "switched to concept-b.png in gallery", timeoutMs: 10_000 },
  );
  expect(await app.text('[data-testid="viewer-pager-count"]')).toBe("2/2");

  // 2. Measure docked panel width & terminal pane width -> Expand across interior -> verify top rail stays visible & terminal never reflows!
  const beforeExpand = await app.eval<{ sideW: number; paneW: number; railH: number }>(`(() => {
    const side = document.querySelector(".side-panel").getBoundingClientRect();
    const pane = document.querySelector(".stage .pane.focused").getBoundingClientRect();
    const rail = document.querySelector(".rail").getBoundingClientRect();
    return { sideW: Math.round(side.width), paneW: Math.round(pane.width), railH: Math.round(rail.height) };
  })()`);
  expect(beforeExpand.sideW).toBeGreaterThanOrEqual(240);
  expect(beforeExpand.railH).toBeGreaterThanOrEqual(40);

  await app.click({ name: "Expand Viewer across VibeForge (F)", role: "button", within: ".side-panel" });
  await app.waitFor('document.querySelector("[data-testid=viewer-panel]")?.dataset.mode === "expanded"', {
    what: "Viewer expanded across interior",
  });
  const whileExpanded = await app.eval<{ top: number; width: number; innerW: number; railBottom: number; paneW: number }>(`(() => {
    const side = document.querySelector(".side-panel").getBoundingClientRect();
    const rail = document.querySelector(".rail").getBoundingClientRect();
    const pane = document.querySelector(".stage .pane.focused").getBoundingClientRect();
    return {
      top: Math.round(side.top),
      width: Math.round(side.width),
      innerW: window.innerWidth,
      railBottom: Math.round(rail.bottom),
      paneW: Math.round(pane.width),
    };
  })()`);
  expect(whileExpanded.top).toBeGreaterThanOrEqual(whileExpanded.railBottom - 1);
  expect(whileExpanded.width).toBeGreaterThanOrEqual(whileExpanded.innerW - 2);
  // Terminal kept exact pixel width thanks to `.side-panel-spacer`!
  expect(Math.abs(whileExpanded.paneW - beforeExpand.paneW)).toBeLessThanOrEqual(2);

  // Fullscreen & Escape back to expanded -> Restore back to exact previous docked width!
  await app.click({ name: "Fullscreen (Shift+F)", role: "button", within: '[data-testid="viewer-panel"]' });
  await app.waitFor('document.querySelector("[data-testid=viewer-panel]")?.dataset.mode === "fullscreen"', {
    what: "Viewer entered fullscreen",
  });
  expect(await app.eval<number>('Math.round(document.querySelector(".side-panel").getBoundingClientRect().top)')).toBe(0);
  await app.key("Escape");
  await app.waitFor('document.querySelector("[data-testid=viewer-panel]")?.dataset.mode === "expanded"', {
    what: "Escape exited fullscreen back to expanded",
  });
  await app.click({ name: "Restore side panel (Esc)", role: "button", within: '[data-testid="viewer-panel"]' });
  await app.waitFor('document.querySelector("[data-testid=viewer-panel]")?.dataset.mode === "docked"', {
    what: "Restored docked Viewer",
  });
  const afterRestoreW = await app.eval<number>('Math.round(document.querySelector(".side-panel").getBoundingClientRect().width)');
  expect(afterRestoreW).toBe(beforeExpand.sideW);

  // Terminal session is completely undisturbed with scrollback intact.
  await term.waitForText("TERMINAL_ALIVE_SENTINEL_42", 5_000);

  // 3. Verify additional file types + security isolation via `vibeforge show`:
  // SVG (isolated, no script execution)
  await app.call("pty.write", ptyId, "vibeforge show renders/emblem.svg\r");
  await app.waitFor('document.querySelector("[data-testid=viewer-image-dims]")?.textContent === "240×140"', {
    what: "emblem.svg loaded",
  });
  expect(await app.eval<boolean>("Boolean(window.__VF_SVG_XSS)")).toBe(false);

  // PDF (native iframe streaming over vf-viewer://)
  await app.call("pty.write", ptyId, "vibeforge show docs/brief.pdf\r");
  await app.waitFor('Boolean(document.querySelector("[data-testid=viewer-pdf-frame]"))', { what: "PDF iframe loaded" });
  expect(await app.eval<string>('document.querySelector("[data-testid=viewer-pdf-frame]")?.getAttribute("src") ?? ""')).toMatch(/^vf-viewer:\/\/media\/.*brief\.pdf$/);

  // WAV audio (Range streaming over vf-viewer://)
  await app.call("pty.write", ptyId, "vibeforge show docs/tone.wav\r");
  await app.waitFor(
    'Boolean(document.querySelector("[data-testid=viewer-audio] audio")?.readyState >= 1)',
    { what: "WAV audio metadata loaded over vf-viewer://", timeoutMs: 10_000 },
  );

  // HTML (sandboxed iframe, scripts stripped & blocked)
  await app.call("pty.write", ptyId, "vibeforge show docs/card.html\r");
  await app.waitFor('Boolean(document.querySelector("[data-testid=viewer-html-frame]"))', { what: "Isolated HTML iframe loaded" });
  expect(await app.eval<string>('document.querySelector("[data-testid=viewer-html-frame]")?.getAttribute("sandbox")')).toBe("");
  expect(await app.eval<boolean>("Boolean(window.__VF_HTML_XSS)")).toBe(false);

  fs.writeFileSync(htmlFile, "<html><body><h1>Replacement Card</h1></body></html>");
  await app.waitFor('document.querySelector("[data-testid=viewer-html-frame]")?.srcdoc.includes("Replacement Card")', {
    what: "HTML subframe navigation keeps the Live watch",
  });

  // CSV table
  await app.call("pty.write", ptyId, "vibeforge show docs/metrics.csv\r");
  await app.waitFor('Boolean(document.querySelector("[data-testid=viewer-csv-table]")?.textContent?.includes("Neon"))', {
    what: "CSV table rendered",
  });

  // JSON formatted view
  await app.call("pty.write", ptyId, "vibeforge show docs/config.json\r");
  await app.waitFor('Boolean(document.querySelector("[data-testid=viewer-code-text]")?.textContent?.includes("fullscreen"))', {
    what: "Formatted JSON rendered",
  });

  // Source links refer to the original file, including lines beyond the first page.
  fs.writeFileSync(path.join(docs, "source.json"), "[\n" + "1,\n".repeat(1000) + "1234\n]");
  await app.call("pty.write", ptyId, "vibeforge show docs/source.json --line 1002\r");
  await app.waitFor('document.querySelector(".preview-line.is-target .preview-ln")?.textContent === "1002" && document.querySelector(".preview-line.is-target .preview-code")?.textContent === "1234"', {
    what: "targeted source line on a later page",
  });

  // 3D STL model
  await app.call("pty.write", ptyId, "vibeforge show renders/cube.stl\r");
  await app.waitFor(
    'Boolean(document.querySelector("[data-testid=viewer-3d-stats]")?.textContent?.includes("12 tris"))',
    { what: "3D STL cube rendered with 12 triangles", timeoutMs: 10_000 },
  );

  // Unsupported binary
  await app.call("pty.write", ptyId, "vibeforge show docs/archive.dat\r");
  await app.waitFor('Boolean(document.querySelector("[data-testid=viewer-unsupported-state]"))', {
    what: "Unsupported binary fallback card rendered",
  });

  // Protected path `.env` MUST be refused!
  await app.call("pty.write", ptyId, 'vibeforge show .env; echo "ENV_EXIT:$?"\r');
  await term.waitForText("ENV_EXIT:1", 10_000);
  expect(await app.eval<string>('document.querySelector("[data-testid=viewer-panel]")?.dataset.path ?? ""')).not.toContain(".env");

  // 4. Voice-to-viewer Viby flow from Viby view: generate a fresh image and ask Viby "show that image in the viewer"!
  const freshImg = path.join(renders, "fresh-hero.png");
  fs.writeFileSync(freshImg, makePng(400, 260, [52, 211, 153]));
  // Bump mtime clearly ahead so fresh-hero.png is the unmistakable newest image.
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(freshImg, future, future);

  await app.go("Viby");
  await app.waitFor('Boolean(document.querySelector(".viby-sees"))', { what: "Viby view open" });

  await app.call("orchestrator.ask", "show that image in the viewer");

  // Automatically navigated to Code and slid the Viewer open on fresh-hero.png!
  await app.waitFor(
    'document.querySelector("[data-testid=viewer-image-dims]")?.textContent === "400×260"',
    { what: "Viby switched to Code and showed fresh-hero.png in Viewer", timeoutMs: 10_000 },
  );
  const vibyView = await app.call<{ turns: Array<{ reply?: string; text?: string }> }>("orchestrator.get");
  const lastReply = vibyView.turns.at(-1)?.reply ?? vibyView.turns.at(-1)?.text ?? "";
  expect(lastReply).toContain("fresh-hero.png");
  expect(app.blockedRequests).toEqual([]);
});

test("a large JSON preview keeps a small page of lines, searches across pages and releases its file watch", async () => {
  const app = await launchApp({ mainProcess: true });
  const rows = Array.from({ length: 6000 }, (_, i) => "item-" + i);
  const repo = app.repo("large-preview", { "events.json": JSON.stringify(rows) });
  await app.call("workspaces.add", repo);
  await app.go("Code");
  await app.main('(() => { const handlers = require("electron").ipcMain._invokeHandlers; const call = handlers.get("vf:call"); handlers.set("vf:call", (event, method, ...args) => { if (method === "files.watch") globalThis.watchRoot = args[0]; return call(event, method, ...args); }); return true; })()');
  await app.key("Ctrl+p");
  await app.waitFor('document.querySelector("[data-testid=quick-file-modal] input") === document.activeElement && !!document.activeElement', { what: "file search focus" });
  await app.insertText("events.json");
  await app.waitFor('document.querySelector(".quick-file-row.is-selected")?.innerText.includes("events.json")', { what: "events.json selected" });
  await app.key("Enter");
  await app.waitFor('document.querySelector(".preview-line")?.textContent.includes("[")', { what: "JSON preview" });
  const count = () => app.eval<number>('document.querySelectorAll(".preview-line").length');
  expect(await count()).toBeLessThanOrEqual(1000);
  await app.click({ name: "1", role: "button", within: ".viewer-doc-wrap" });
  await app.click({ name: "Next lines", role: "button" });
  await app.waitFor('document.querySelector(".preview-ln")?.textContent === "1001"', { what: "the next block of lines" });
  await app.eval('document.querySelector(".preview-ln").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))');
  await app.waitFor('document.querySelector(".viewer-doc-wrap .chip.accent")?.textContent === "L1-1001"', { what: "range across pages" });
  await app.click({ name: "Find…", role: "button", within: ".viewer-doc-wrap" });
  await app.waitFor('document.activeElement.matches(".viewer-find-bar input")', { what: "find focus" });
  await app.insertText("item-5999");
  await app.waitFor('document.querySelector(".preview-line.is-current-match .preview-ln")?.textContent === "6001"', { what: "match on the last page" });
  await app.click({ name: "Previous lines", role: "button" });
  await app.click({ name: "Next match", role: "button", within: ".viewer-doc-wrap" });
  await app.waitFor('document.querySelector(".preview-line.is-current-match .preview-ln")?.textContent === "6001"', { what: "find returns to a single match" });
  await app.eval('document.querySelector(".viewer-find-bar input").focus()');
  await app.key("Escape");
  await app.click({ name: "Source", role: "button", within: ".viewer-doc-wrap" });
  await app.waitFor(async () => (await count()) === 1, { what: "one line of JSON source" });
  await app.click({ name: "Formatted", role: "button", within: ".viewer-doc-wrap" });
  await app.waitFor(async () => (await count()) > 1, { what: "formatted JSON restored" });
  await app.waitFor(async () => (await app.main("globalThis.watchRoot")) === repo, { what: "live file watch" });
  await app.click({ name: "Live", role: "button", within: "[data-testid=viewer-panel]" });
  await app.waitFor(async () => (await app.main("globalThis.watchRoot")) === null, { what: "watch released when Live is off" });
});
