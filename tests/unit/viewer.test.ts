import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatViewerMediaUrl,
  handleViewerProtocolRequest,
  parseByteRange,
  parseViewerMediaToken,
  ViewerMediaRegistry,
} from "../../electron/viewer-protocol.js";
import { parseTalkRequest } from "../../src/core/control.js";
import { listViewerSiblingsAsync, readFilePreviewAsync, scanRecentWorkspaceArtifactsAsync } from "../../src/core/files.js";
import { TeamService } from "../../src/core/team-service.js";
import type { CodeWorkbenchEvent } from "../../src/core/types.js";
import { parseGlb, parseModel3D, parseObj, parseStl } from "../../src/shared/model3d.js";
import { parseWorkbenchAction } from "../../src/shared/orchestrator-intel.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { classifyStepRisk, isReadOnlyStep } from "../../src/shared/orchestrator-risk.js";
import type { OrchestratorStep, PlanContext } from "../../src/shared/orchestrator.js";
import {
  buildIsolatedHtmlSrcDoc,
  formatPreviewJson,
  isJsonFile,
  isSvgFile,
  isTabularFile,
  matchesViewerKind,
  normalizeViewerKindFilter,
  parseDelimitedTable,
  tokenizeCodeLine,
  viewerKindBadge,
} from "../../src/shared/viewer.js";

const dirs: string[] = [];
function makeTmp(prefix = "vf-viewer-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Builds a valid binary STL buffer containing one triangle. */
function buildBinaryStl(): Uint8Array {
  const buf = new ArrayBuffer(84 + 50);
  const view = new DataView(buf);
  view.setUint32(80, 1, true);
  // normal (0, 0, 1)
  view.setFloat32(84, 0, true);
  view.setFloat32(88, 0, true);
  view.setFloat32(92, 1, true);
  // v0 (0,0,0), v1 (1,0,0), v2 (0,1,0)
  view.setFloat32(96, 0, true);
  view.setFloat32(100, 0, true);
  view.setFloat32(104, 0, true);
  view.setFloat32(108, 1, true);
  view.setFloat32(112, 0, true);
  view.setFloat32(116, 0, true);
  view.setFloat32(120, 0, true);
  view.setFloat32(124, 1, true);
  view.setFloat32(128, 0, true);
  return new Uint8Array(buf);
}

/** Builds a valid minimal glTF 2.0 binary (.glb) containing one indexed colored triangle. */
function buildMinimalGlb(): Uint8Array {
  const bin = new ArrayBuffer(36 + 8);
  const f32 = new Float32Array(bin, 0, 9);
  f32.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const u16 = new Uint16Array(bin, 36, 3);
  u16.set([0, 1, 2]);
  const jsonObj = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 44 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0.4, 0.2, 1] } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
  };
  let jsonBytes = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  if (jsonPad) {
    const padded = new Uint8Array(jsonBytes.byteLength + jsonPad);
    padded.set(jsonBytes);
    padded.fill(0x20, jsonBytes.byteLength);
    jsonBytes = padded;
  }
  const binBytes = new Uint8Array(bin);
  const totalLen = 12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  const binOff = 20 + jsonBytes.byteLength;
  view.setUint32(binOff, binBytes.byteLength, true);
  view.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBytes, binOff + 8);
  return out;
}

describe("viewer shared helpers", () => {
  it("bounds indentation before expanding compact JSON in the Viewer", () => {
    expect(formatPreviewJson("[1,2]")).toBe(JSON.stringify([1, 2], null, 2));
    expect(formatPreviewJson("[".repeat(256) + "1,".repeat(5000) + "0" + "]".repeat(256))).toBeNull();
    expect(formatPreviewJson("{")).toBeNull();
  });
  it("normalizes kind filters, detects structured extensions, and formats badges", () => {
    expect(normalizeViewerKindFilter("photo")).toBe("image");
    expect(normalizeViewerKindFilter("clip")).toBe("video");
    expect(normalizeViewerKindFilter("song")).toBe("audio");
    expect(normalizeViewerKindFilter("document")).toBe("pdf");
    expect(normalizeViewerKindFilter("3d")).toBe("model3d");
    expect(normalizeViewerKindFilter("webpage")).toBe("html");
    expect(normalizeViewerKindFilter("media")).toBe("media");
    expect(normalizeViewerKindFilter("unknown")).toBeNull();

    expect(matchesViewerKind("image", "media")).toBe(true);
    expect(matchesViewerKind("pdf", "media")).toBe(false);
    expect(matchesViewerKind("pdf", null)).toBe(true);

    expect(isJsonFile("/tmp/data.json")).toBe(true);
    expect(isJsonFile("/tmp/data.txt")).toBe(false);
    expect(isTabularFile("/tmp/metrics.csv")).toBe("csv");
    expect(isTabularFile("/tmp/metrics.tsv")).toBe("tsv");
    expect(isTabularFile("/tmp/metrics.md")).toBeNull();
    expect(isSvgFile("/tmp/logo.SVG")).toBe(true);

    expect(viewerKindBadge("image", "/tmp/hero.png")).toBe("PNG");
    expect(viewerKindBadge("model3d", "/tmp/mesh")).toBe("3D");
  });

  it("parses CSV/TSV respecting quotes, escaped quotes, and row caps", () => {
    const csv = 'name,note,score\r\n"Alice, A.","Said ""hi""",98\r\nBob,Plain,87\r\n';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.headers).toEqual(["name", "note", "score"]);
    expect(parsed.rows).toEqual([
      ["Alice, A.", 'Said "hi"', "98"],
      ["Bob", "Plain", "87"],
    ]);
    expect(parsed.truncated).toBe(false);

    const huge = ["a,b", ...Array.from({ length: 12 }, (_, i) => `${i},v${i}`)].join("\n");
    const capped = parseDelimitedTable(huge, ",", 5);
    expect(capped.rows).toHaveLength(5);
    expect(capped.truncated).toBe(true);
  });

  it("isolates HTML with strict CSP and strips script tags", () => {
    const wrapped = buildIsolatedHtmlSrcDoc(
      '<html><head><title>X</title></head><body><script>alert(1)</script ><scr<script>ipt>alert(2)</script><script src="x.js"><p>Hello</p></body></html>',
    );
    expect(wrapped).toContain("Content-Security-Policy");
    expect(wrapped).toContain("script-src 'none'");
    expect(wrapped).not.toContain("<script");
    expect(wrapped).not.toContain("alert(1)");
    expect(wrapped).not.toContain("alert(2)");
    expect(wrapped).toContain("<p>Hello</p>");

    const frag = buildIsolatedHtmlSrcDoc("<h1>Fragment</h1>");
    expect(frag).toContain("<!doctype html>");
    expect(frag).toContain("<h1>Fragment</h1>");
  });

  it("tokenizes code lines cleanly across TypeScript, JSON, YAML, HTML, SQL, and Python", () => {
    const tsTokens = tokenizeCodeLine('export const n = 42; // answer', ".ts");
    expect(tsTokens.some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
    expect(tsTokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(tsTokens.some((t) => t.kind === "comment")).toBe(true);

    const jsonTokens = tokenizeCodeLine('  "title": "VibeForge"', ".json");
    expect(jsonTokens.some((t) => t.kind === "property" && t.text === '"title"')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === "string" && t.text === '"VibeForge"')).toBe(true);

    const yamlTokens = tokenizeCodeLine("name: viewer # comment", ".yaml");
    expect(yamlTokens.some((t) => t.kind === "property" && t.text === "name")).toBe(true);
    expect(yamlTokens.some((t) => t.kind === "comment")).toBe(true);

    const htmlTokens = tokenizeCodeLine("<div class=\"box\">hi</div>", ".html");
    expect(htmlTokens.some((t) => t.kind === "tag")).toBe(true);

    const sqlTokens = tokenizeCodeLine("SELECT 1 -- ok", ".sql");
    expect(sqlTokens.some((t) => t.kind === "comment")).toBe(true);
  });
});

describe("3D model parsers (STL, OBJ, GLB)", () => {
  it("parses binary STL, ASCII STL, OBJ quads, and glTF 2.0 GLB", () => {
    const binMesh = parseStl(buildBinaryStl());
    expect(binMesh.format).toBe("stl");
    expect(binMesh.triangleCount).toBe(1);
    expect(binMesh.vertexCount).toBe(3);

    const asciiStl = new TextEncoder().encode(
      "solid tri\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid tri\n",
    );
    const asciiMesh = parseModel3D(asciiStl, "/tmp/demo.stl");
    expect(asciiMesh.triangleCount).toBe(1);
    expect(asciiMesh.radius).toBeGreaterThan(0);

    const objMesh = parseObj("v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n");
    expect(objMesh.format).toBe("obj");
    expect(objMesh.triangleCount).toBe(2);

    const glbMesh = parseGlb(buildMinimalGlb());
    expect(glbMesh.format).toBe("glb");
    expect(glbMesh.triangleCount).toBe(1);
    expect(glbMesh.colors).toBeDefined();
    expect(glbMesh.colors?.[0]).toBeCloseTo(1, 3);

    expect(() => parseModel3D(new Uint8Array([1, 2, 3]), "/tmp/demo.fbx")).toThrow(/supports STL, OBJ, and binary GLB/);
    expect(() => parseStl(new Uint8Array([1, 2]))).toThrow();
    expect(() => parseObj("# no faces\nv 0 0 0\n")).toThrow(/no faces/);
  });
});

describe("vf-viewer streaming protocol & security", () => {
  it("streams full responses, HTTP 206 byte ranges, SVG CSP, inline PDF headers, and enforces App Lock & Protected Paths", async () => {
    const root = makeTmp();
    const videoFile = path.join(root, "clip.mp4");
    const svgFile = path.join(root, "diagram.svg");
    const pdfFile = path.join(root, "report.pdf");
    const secretFile = path.join(root, ".env");
    fs.writeFileSync(videoFile, "0123456789abcdefghij");
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    fs.writeFileSync(pdfFile, "%PDF-1.4\n%%EOF\n");
    fs.writeFileSync(secretFile, "SECRET=123");

    const registry = new ViewerMediaRegistry(16);
    const videoUrl = registry.register(videoFile, "video/mp4");
    const svgUrl = registry.register(svgFile, "image/svg+xml");
    const pdfUrl = registry.register(pdfFile, "application/pdf");
    const secretUrl = registry.register(secretFile, "text/plain");

    expect(parseViewerMediaToken(videoUrl)).toBeTruthy();
    expect(parseViewerMediaToken("https://example.com/x")).toBeNull();
    expect(parseByteRange("bytes=0-4", 20)).toEqual({ start: 0, end: 4 });
    expect(parseByteRange("bytes=15-", 20)).toEqual({ start: 15, end: 19 });
    expect(parseByteRange("bytes=-5", 20)).toEqual({ start: 15, end: 19 });
    expect(parseByteRange("bytes=99-100", 20)).toBeNull();
    expect(formatViewerMediaUrl("abc123456789012345", videoFile)).toBe("vf-viewer://media/abc123456789012345/clip.mp4");

    let locked = false;
    let protectedPaths = [secretFile];
    const opts = { isLocked: () => locked, protectedPaths: () => protectedPaths, homeDir: root };

    // Full GET
    const full = await handleViewerProtocolRequest(new Request(videoUrl), registry, opts);
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await full.text()).toBe("0123456789abcdefghij");

    // Partial Range GET (206)
    const partial = await handleViewerProtocolRequest(new Request(videoUrl, { headers: { Range: "bytes=4-9" } }), registry, opts);
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 4-9/20");
    expect(partial.headers.get("content-length")).toBe("6");
    expect(await partial.text()).toBe("456789");

    // Invalid Range -> 416
    const badRange = await handleViewerProtocolRequest(new Request(videoUrl, { headers: { Range: "bytes=500-600" } }), registry, opts);
    expect(badRange.status).toBe(416);

    // HEAD
    const head = await handleViewerProtocolRequest(new Request(videoUrl, { method: "HEAD" }), registry, opts);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("20");

    // POST refused
    const post = await handleViewerProtocolRequest(new Request(videoUrl, { method: "POST" }), registry, opts);
    expect(post.status).toBe(405);

    // SVG carries restrictive sandbox CSP
    const svgRes = await handleViewerProtocolRequest(new Request(svgUrl), registry, opts);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
    expect(svgRes.headers.get("content-security-policy")).toContain("default-src 'none'");

    // PDF carries inline Content-Disposition
    const pdfRes = await handleViewerProtocolRequest(new Request(pdfUrl), registry, opts);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-disposition")).toContain("inline");

    // Live Protected Paths enforcement
    const blockedRes = await handleViewerProtocolRequest(new Request(secretUrl), registry, opts);
    expect(blockedRes.status).toBe(403);

    // Live App Lock enforcement
    locked = true;
    const lockedRes = await handleViewerProtocolRequest(new Request(videoUrl), registry, opts);
    expect(lockedRes.status).toBe(403);
    locked = false;

    // Clear removes all tokens
    registry.clear();
    expect(registry.size).toBe(0);
    const afterClear = await handleViewerProtocolRequest(new Request(videoUrl), registry, opts);
    expect(afterClear.status).toBe(404);
  });
});

describe("streaming file preview, siblings, and workspace artifact scanning", () => {
  it("streams media/PDF/3D without loading bytes into RAM, includes bounded SVG text, and excludes protected files", async () => {
    const root = makeTmp();
    const png = path.join(root, "a-hero.png");
    const svg = path.join(root, "b-icon.svg");
    const pdf = path.join(root, "c-doc.pdf");
    const stl = path.join(root, "d-mesh.stl");
    const html = path.join(root, "e-card.html");
    const secret = path.join(root, "secret.png");
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(svg, "<svg></svg>");
    fs.writeFileSync(pdf, "%PDF-1.4");
    fs.writeFileSync(stl, buildBinaryStl());
    fs.writeFileSync(html, "<h1>Hi</h1>");
    fs.writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const pngRes = await readFilePreviewAsync(png, [secret], root, { streamMedia: true });
    expect(pngRes).toMatchObject({ kind: "image", mime: "image/png", streamed: true, tooLarge: false });
    expect(pngRes.bytes).toBeUndefined();

    const svgRes = await readFilePreviewAsync(svg, [secret], root, { streamMedia: true });
    expect(svgRes).toMatchObject({ kind: "image", mime: "image/svg+xml", streamed: true, text: "<svg></svg>" });

    const pdfRes = await readFilePreviewAsync(pdf, [secret], root, { streamMedia: true });
    expect(pdfRes).toMatchObject({ kind: "pdf", mime: "application/pdf", streamed: true });

    const stlRes = await readFilePreviewAsync(stl, [secret], root, { streamMedia: true });
    expect(stlRes).toMatchObject({ kind: "model3d", mime: "model/stl", streamed: true, tooLarge: false });

    const htmlRes = await readFilePreviewAsync(html, [secret], root, { streamMedia: true });
    expect(htmlRes).toMatchObject({ kind: "html", mime: "text/html", text: "<h1>Hi</h1>" });

    const siblings = await listViewerSiblingsAsync(png, [secret], root);
    expect(siblings.map((s) => s.name)).toEqual(["a-hero.png", "b-icon.svg", "c-doc.pdf", "d-mesh.stl", "e-card.html"]);

    const scanned = await scanRecentWorkspaceArtifactsAsync(root, [secret], root, { preferVisual: true });
    expect(scanned.some((item) => item.name === "secret.png")).toBe(false);
    expect(scanned.length).toBe(5);
  });
});

describe("ViewerDesk, vibeforge show, and Viby voice-to-viewer orchestration", () => {
  function createDesk() {
    const base = makeTmp("vf-desk-");
    const configRoot = path.join(base, "config");
    const dataRoot = path.join(base, "data");
    const wsDir = path.join(base, "project");
    fs.mkdirSync(wsDir, { recursive: true });
    const workbenchEvents: CodeWorkbenchEvent[] = [];
    const shownRoutes: unknown[] = [];
    const audits: unknown[] = [];
    const svc = new TeamService({
      configRoot,
      dataRoot,
      home: base,
      appStartedAt: new Date("2026-12-29T00:00:00Z"),
      now: () => new Date("2026-12-29T00:05:00Z"),
      host: {
        spawn: async () => ({ ptyId: "pty-1", pid: 123 }),
        write: async () => undefined,
        send: async () => undefined,
        kill: async () => undefined,
        record: async () => undefined,
        notify: () => undefined,
        snapshotGit: async () => "",
        gitHead: async () => null,
        resolveBin: () => null,
        show: (route) => shownRoutes.push(route),
        codeWorkbench: (event) => workbenchEvents.push(event),
        audit: (event) => audits.push(event),
      },
    });
    const wsFile = svc.addWorkspace(wsDir);
    const ws = wsFile.workspaces[0]!;
    return { svc, ws, wsDir, base, workbenchEvents, shownRoutes, audits };
  }

  it("parses `vibeforge show` control requests and presents single/batch files while blocking Protected Paths", () => {
    expect(parseTalkRequest(JSON.stringify({ op: "show", paths: ["out/a.png", "out/b.png"], mode: "expanded", line: 12, title: "Hero", focus: true }))).toMatchObject({
      op: "show",
      paths: ["out/a.png", "out/b.png"],
      mode: "expanded",
      line: 12,
      title: "Hero",
      focus: true,
    });
    expect(parseTalkRequest(JSON.stringify({ op: "show", paths: [] }))).toBeNull();

    const { svc, ws, wsDir, workbenchEvents, shownRoutes, audits } = createDesk();
    const outDir = path.join(wsDir, "renders");
    fs.mkdirSync(outDir, { recursive: true });
    const img1 = path.join(outDir, "hero-1.png");
    const img2 = path.join(outDir, "hero-2.png");
    const envFile = path.join(wsDir, ".env");
    fs.writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(envFile, "API_KEY=secret");

    const res = svc.presentInViewer({
      paths: ["renders/hero-1.png", "renders/hero-2.png"],
      cwd: wsDir,
      mode: "expanded",
      title: "Hero Concepts",
      source: "cli",
    });
    expect(res).toMatchObject({ ok: true, name: "hero-1.png", kind: "image", count: 2, mode: "expanded", workspace: ws.name });
    expect(workbenchEvents.at(-1)).toMatchObject({
      kind: "viewer-open",
      workspaceId: ws.id,
      path: fs.realpathSync(img1),
      paths: [fs.realpathSync(img1), fs.realpathSync(img2)],
      mode: "expanded",
      title: "Hero Concepts",
      preserveFocus: true,
    });
    expect(shownRoutes).toHaveLength(0);

    // Protected path is refused and audited
    const blocked = svc.presentInViewer({ paths: [".env"], cwd: wsDir, source: "cli" });
    expect(blocked.ok).toBe(false);
    expect(audits.length).toBeGreaterThan(0);

    // Missing file and folder are refused cleanly
    expect(svc.presentInViewer({ paths: ["missing.png"], cwd: wsDir, source: "cli" }).ok).toBe(false);
    expect(svc.presentInViewer({ paths: ["renders"], cwd: wsDir, source: "cli" }).ok).toBe(false);
  });

  it("resolves conversational references, batches same-folder renders, and flags genuine ambiguity", async () => {
    const { svc, ws, wsDir } = createDesk();
    const renders = path.join(wsDir, "renders");
    const docs = path.join(wsDir, "docs");
    fs.mkdirSync(renders, { recursive: true });
    fs.mkdirSync(docs, { recursive: true });
    const renderA = path.join(renders, "concept-a.png");
    const renderB = path.join(renders, "concept-b.png");
    const docPdf = path.join(docs, "spec.pdf");
    fs.writeFileSync(renderA, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(renderB, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(docPdf, "%PDF-1.4");

    // 1. Explicit path resolves directly
    const explicit = await svc.viewer.resolveReference({ query: "docs/spec.pdf", workspaceId: ws.id });
    expect(explicit.status).toBe("resolved");
    if (explicit.status === "resolved") expect(explicit.artifact.name).toBe("spec.pdf");

    // 2. Conversational kind filter ("that image") batches same-folder renders
    const imgMatch = await svc.viewer.resolveReference({ kind: "image", workspaceId: ws.id });
    expect(imgMatch.status).toBe("resolved");
    if (imgMatch.status === "resolved") {
      expect(imgMatch.artifact.kind).toBe("image");
      expect(imgMatch.related.length).toBe(2);
    }

    // 3. Path mentioned in recent CLI output wins decisively
    const mentioned = await svc.viewer.resolveReference({
      workspaceId: ws.id,
      recentTexts: ["Done! I generated the specification at docs/spec.pdf for review."],
    });
    expect(mentioned.status).toBe("resolved");
    if (mentioned.status === "resolved") expect(mentioned.artifact.name).toBe("spec.pdf");

    // 4. Unrelated files in different folders with equal recency & no kind/mention -> ambiguous!
    const otherFolder = path.join(wsDir, "exports");
    fs.mkdirSync(otherFolder, { recursive: true });
    const otherImg = path.join(otherFolder, "banner.png");
    fs.writeFileSync(otherImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const sameTime = new Date("2026-12-29T00:04:55Z");
    fs.utimesSync(docPdf, sameTime, sameTime);
    fs.utimesSync(otherImg, sameTime, sameTime);
    fs.rmSync(renderA);
    fs.rmSync(renderB);
    const ambig = await svc.viewer.resolveReference({ workspaceId: ws.id });
    expect(ambig.status).toBe("ambiguous");
    if (ambig.status === "ambiguous") {
      expect(ambig.candidates.map((c) => c.name).sort()).toEqual(["banner.png", "spec.pdf"]);
    }

    // 5. A brand-new unviewed image created AFTER a previously viewed image wins decisively
    svc.presentInViewer({ paths: ["exports/banner.png"], cwd: wsDir, source: "cli" });
    const brandNew = path.join(otherFolder, "fresh-render.png");
    fs.writeFileSync(brandNew, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const newerTime = new Date(sameTime.getTime() + 10_000);
    fs.utimesSync(brandNew, newerTime, newerTime);
    const freshPick = await svc.viewer.resolveReference({ kind: "image", workspaceId: ws.id });
    expect(freshPick.status).toBe("resolved");
    if (freshPick.status === "resolved") expect(freshPick.artifact.name).toBe("fresh-render.png");
  });

  it("parses Viby workbench actions, reflexes, and read-only vs Protected Path risk rules", () => {
    expect(parseWorkbenchAction({ prompt: "viewer renders/hero.png", options: "mode=expanded" })).toEqual({
      op: "viewer-open",
      target: "renders/hero.png",
      mode: "expanded",
    });
    expect(parseWorkbenchAction({ prompt: "viewer-expand" })).toEqual({ op: "viewer-mode", mode: "expanded" });
    expect(parseWorkbenchAction({ prompt: "viewer-fullscreen" })).toEqual({ op: "viewer-mode", mode: "fullscreen" });
    expect(parseWorkbenchAction({ prompt: "viewer-restore" })).toEqual({ op: "viewer-mode", mode: "docked" });
    expect(parseWorkbenchAction({ prompt: "viewer-next" })).toEqual({ op: "viewer-nav", direction: "next" });
    expect(parseWorkbenchAction({ prompt: "viewer-prev" })).toEqual({ op: "viewer-nav", direction: "prev" });
    expect(parseWorkbenchAction({ prompt: "close-viewer" })).toEqual({ op: "side", tab: "close" });

    const ctx: PlanContext = {
      workspaces: [{ id: "ws-1", name: "App", folder: "~/app", git: true }],
      engines: [],
      running: [],
      copies: [],
    };
    const looking = { view: "code", workspaceId: "ws-1" };
    expect(resolveLocalReflex("show that in the viewer", ctx, looking)).toMatchObject({
      kind: "steps",
      tag: "workbench",
      rawSteps: [{ kind: "workbench", prompt: "viewer", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("show the latest image in the viewer expanded", ctx, looking)).toMatchObject({
      kind: "steps",
      tag: "workbench",
      rawSteps: [{ kind: "workbench", prompt: "viewer", options: "kind=image, mode=expanded", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("show renders/hero.png in the viewer", ctx, looking)).toMatchObject({
      kind: "steps",
      tag: "workbench",
      rawSteps: [{ kind: "workbench", prompt: "viewer", target: "renders/hero.png", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("expand the viewer", ctx, looking)).toMatchObject({
      kind: "steps",
      rawSteps: [{ kind: "workbench", prompt: "viewer-expand", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("put the viewer in fullscreen", ctx, looking)).toMatchObject({
      kind: "steps",
      rawSteps: [{ kind: "workbench", prompt: "viewer-fullscreen", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("restore the viewer", ctx, looking)).toMatchObject({
      kind: "steps",
      rawSteps: [{ kind: "workbench", prompt: "viewer-restore", workspace: "ws-1" }],
    });
    expect(resolveLocalReflex("next image in the viewer", ctx, looking)).toMatchObject({
      kind: "steps",
      rawSteps: [{ kind: "workbench", prompt: "viewer-next", workspace: "ws-1" }],
    });

    const baseStep: OrchestratorStep = {
      id: "s1",
      kind: "workbench",
      engineId: "",
      workspaceId: "ws-1",
      branch: "",
      prompt: "viewer",
      target: "renders/hero.png",
      asked: "",
      state: "planned",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
    };
    expect(classifyStepRisk(baseStep, ctx).risk).toBe("read");
    expect(isReadOnlyStep(baseStep)).toBe(true);

    const secretStep: OrchestratorStep = { ...baseStep, target: "~/.ssh/id_rsa" };
    expect(classifyStepRisk(secretStep, ctx).risk).toBe("high");
    expect(isReadOnlyStep(secretStep)).toBe(false);
  });

  it("executes Viby voice-to-viewer reflex and inspect(artifacts|viewer) end to end on TeamService", async () => {
    const { svc, ws, wsDir, workbenchEvents, shownRoutes } = createDesk();
    const imgPath = path.join(wsDir, "generated-poster.png");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const shown = await svc.orchestrator.quickAct("show that image in the viewer", { view: "orchestrator", workspaceId: ws.id });
    expect(shown.handled).toBe(true);
    expect(shown.reply).toContain("generated-poster.png");
    expect(workbenchEvents.some((e) => e.kind === "viewer-open" && e.path === fs.realpathSync(imgPath))).toBe(true);
    expect(shownRoutes.some((r) => (r as { view?: string }).view === "code")).toBe(true);

    // Expand & navigate via voice reflexes
    const expanded = await svc.orchestrator.quickAct("expand the viewer", { view: "code", workspaceId: ws.id });
    expect(expanded.handled).toBe(true);
    expect(workbenchEvents.at(-1)).toMatchObject({ kind: "viewer-mode", mode: "expanded" });

    const nav = await svc.orchestrator.quickAct("next image in the viewer", { view: "code", workspaceId: ws.id });
    expect(nav.handled).toBe(true);
    expect(workbenchEvents.at(-1)).toMatchObject({ kind: "viewer-nav", direction: "next" });

    // Viewer state and artifacts are surfaced in PlanContext
    const planSummary = svc.viewer.planSummary();
    expect(planSummary.viewer).toMatchObject({ open: true, mode: "expanded", name: "generated-poster.png" });
    expect(planSummary.recentArtifacts?.some((a) => a.name === "generated-poster.png")).toBe(true);

    // Direct inspect("viewer") and inspect("artifacts") steps
    const { inspectOrchestratorStep } = await import("../../src/core/service/orchestrator-inspect.js");
    const inspectBase = {
      core: svc,
      workspaces: (svc as unknown as { workspaces: never }).workspaces,
      messages: (svc as unknown as { messages: never }).messages,
      copies: (svc.orchestrator as unknown as { copies: never }).copies,
      viewer: svc.viewer,
      looking: () => ({ view: "code", workspaceId: ws.id }),
      models: new Map<string, string[]>(),
      planner: () => "",
      listModels: async () => [],
      buildSettingsContext: () => ({} as never),
      projectsFolder: () => wsDir,
    };
    const dummyStep = (action: string): OrchestratorStep => ({
      id: `i-${action}`,
      kind: "inspect",
      action,
      engineId: "",
      workspaceId: ws.id,
      branch: "",
      prompt: "",
      target: "",
      asked: "",
      state: "planned",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
    });
    const viewerInspect = await inspectOrchestratorStep(inspectBase, dummyStep("viewer"));
    expect(viewerInspect.summary).toContain("expanded");
    expect(viewerInspect.details).toContain("generated-poster.png");
    const artInspect = await inspectOrchestratorStep(inspectBase, dummyStep("artifacts"));
    expect(artInspect.summary).toContain("1 recent artifact");
    expect(artInspect.details).toContain("generated-poster.png");
    expect(vi.isMockFunction(svc.viewer.getState)).toBe(false);
  });
});
