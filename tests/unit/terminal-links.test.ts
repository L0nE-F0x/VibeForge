import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ancestorDirsForReveal, readFilePreview, resolveTerminalFileLink, resolveTerminalFileLinks } from "../../src/core/files.js";
import { Store } from "../../src/core/store.js";
import { defaultSettings } from "../../src/core/store/config.js";
import {
  classifyTerminalUri,
  extractTerminalFileCandidates,
  isLocalWebUrl,
  isPreviewableFileKind,
  normalizeTerminalFileTarget,
  normalizeTerminalUrlTarget,
  resolveDefaultFileAction,
  resolveDefaultUrlAction,
  splitPathLocation,
} from "../../src/shared/terminal-links.js";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-termlinks-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("terminal link classification and extraction", () => {
  it("normalizes link target settings with safe fallbacks", () => {
    expect(normalizeTerminalUrlTarget("browser", "dock")).toBe("browser");
    expect(normalizeTerminalUrlTarget("system", "dock")).toBe("system");
    expect(normalizeTerminalUrlTarget("dock", "system")).toBe("dock");
    expect(normalizeTerminalUrlTarget("weird", "system")).toBe("system");

    expect(normalizeTerminalFileTarget("preview", "system")).toBe("preview");
    expect(normalizeTerminalFileTarget("folder", "preview")).toBe("folder");
    expect(normalizeTerminalFileTarget("system", "preview")).toBe("system");
    expect(normalizeTerminalFileTarget("invalid", "preview")).toBe("preview");
  });

  it("classifies local vs external http(s) URLs and rejects unsafe schemes", () => {
    expect(isLocalWebUrl("http://127.0.0.1:47110/City/Review/reading.html#quay")).toBe(true);
    expect(isLocalWebUrl("http://localhost:5173/app")).toBe(true);
    expect(isLocalWebUrl("http://app.localhost:3000")).toBe(true);
    expect(isLocalWebUrl("https://printer.local/status")).toBe(true);
    expect(isLocalWebUrl("https://github.com/L0nE-F0x/VibeForge")).toBe(false);
    expect(isLocalWebUrl("not-a-url")).toBe(false);
    expect(isLocalWebUrl("")).toBe(false);

    expect(classifyTerminalUri("http://127.0.0.1:47110/reading.html")).toEqual({
      kind: "url",
      url: "http://127.0.0.1:47110/reading.html",
      local: true,
    });
    expect(classifyTerminalUri("https://example.com/docs")).toEqual({
      kind: "url",
      url: "https://example.com/docs",
      local: false,
    });
    expect(classifyTerminalUri("javascript:alert(1)")).toBeNull();
    expect(classifyTerminalUri("data:text/html,hi")).toBeNull();
    expect(classifyTerminalUri("file://remote.example.com/etc/passwd")).toBeNull();
  });

  it("classifies OSC 8 file:// URIs and bare paths with line/col locations", () => {
    expect(classifyTerminalUri("file:///tmp/my%20plan.md#L12-L20")).toEqual({
      kind: "file",
      rawPath: "/tmp/my plan.md",
      line: 12,
    });
    expect(classifyTerminalUri("file://localhost/tmp/src/app.ts#L42C7")).toEqual({
      kind: "file",
      rawPath: "/tmp/src/app.ts",
      line: 42,
      col: 7,
    });
    expect(classifyTerminalUri("/tmp/demo.mp4")).toEqual({
      kind: "file",
      rawPath: "/tmp/demo.mp4",
    });
    expect(classifyTerminalUri("~/notes.md:18:4")).toEqual({
      kind: "file",
      rawPath: "~/notes.md",
      line: 18,
      col: 4,
    });
    expect(splitPathLocation("docs/plan.md")).toEqual({ path: "docs/plan.md" });
  });

  it("extracts plausible file candidates while ignoring URLs, versions, and ratios", () => {
    const line = "See `docs/joint-plan.md`, README.md, src/app.ts:42:10, and /tmp/clip.mp4 (not v4.6.1, 3/5, y/n, --foo/bar, or https://example.com/a.md).";
    const found = extractTerminalFileCandidates(line);
    expect(found.map((c) => c.rawPath)).toEqual(["docs/joint-plan.md", "README.md", "src/app.ts", "/tmp/clip.mp4"]);
    expect(found[2]).toMatchObject({ rawPath: "src/app.ts", line: 42, col: 10 });
    expect(extractTerminalFileCandidates("   ")).toEqual([]);
  });

  it("computes default URL and file actions safely", () => {
    expect(resolveDefaultUrlAction(true, true)).toBe("dock");
    expect(resolveDefaultUrlAction(true, false)).toBe("browser");
    expect(resolveDefaultUrlAction(false, true)).toBe("system");
    expect(resolveDefaultUrlAction(false, true, { terminalWebLinkTarget: "browser" })).toBe("browser");

    expect(isPreviewableFileKind("markdown")).toBe(true);
    expect(isPreviewableFileKind("video")).toBe(true);
    expect(isPreviewableFileKind("audio")).toBe(true);
    expect(isPreviewableFileKind("image")).toBe(true);
    expect(isPreviewableFileKind("text")).toBe(true);
    expect(isPreviewableFileKind("executable")).toBe(false);

    expect(resolveDefaultFileAction({ kind: "markdown" }, true)).toBe("preview");
    expect(resolveDefaultFileAction({ kind: "markdown" }, false)).toBe("system");
    expect(resolveDefaultFileAction({ kind: "markdown" }, true, { terminalFileLinkTarget: "system" })).toBe("system");
    expect(resolveDefaultFileAction({ kind: "markdown" }, true, { terminalFileLinkTarget: "folder" })).toBe("folder");
    expect(resolveDefaultFileAction({ kind: "executable" }, true, { terminalFileLinkTarget: "system" })).toBe("folder");
    expect(resolveDefaultFileAction({ kind: "dir" }, true, { terminalFileLinkTarget: "preview" })).toBe("system");
    expect(resolveDefaultFileAction({ kind: "markdown", blocked: true }, true)).toBe("blocked");
  });
});

describe("file resolution, reveal, preview, and settings persistence", () => {
  it("resolves existing files, classifies media/markdown/executables, and blocks protected paths", () => {
    const root = makeTempDir();
    const docsDir = path.join(root, "docs");
    const secretDir = path.join(root, ".ssh");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    const mdFile = path.join(docsDir, "joint-plan.md");
    const mp4File = path.join(root, "showcase.mp4");
    const wavFile = path.join(root, "theme.wav");
    const pngFile = path.join(root, "shot.png");
    const scriptFile = path.join(root, "deploy.sh");
    const binFile = path.join(root, "custom-tool");
    const makeFile = path.join(root, "Makefile");
    const pdfFile = path.join(root, "manual.pdf");
    const keyFile = path.join(secretDir, "id_rsa");
    fs.writeFileSync(mdFile, "# Joint Plan\n\nPhase 1 ready.\n");
    fs.writeFileSync(mp4File, Buffer.from([0, 0, 0, 24]));
    fs.writeFileSync(wavFile, Buffer.from("RIFF"));
    fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(scriptFile, "#!/bin/sh\necho hi\n", { mode: 0o755 });
    fs.writeFileSync(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
    fs.writeFileSync(makeFile, "all:\n\techo ok\n");
    fs.writeFileSync(pdfFile, "%PDF-1.4");
    fs.writeFileSync(keyFile, "SECRET");

    const protectedPaths = [secretDir];
    expect(resolveTerminalFileLink(`file://${mdFile}#L2`, root, protectedPaths, root)).toMatchObject({
      exists: true,
      path: fs.realpathSync(mdFile),
      kind: "markdown",
      line: 2,
    });
    expect(resolveTerminalFileLink("docs/joint-plan.md:2:3", root, protectedPaths, root)).toMatchObject({
      exists: true,
      kind: "markdown",
      line: 2,
      col: 3,
    });
    expect(resolveTerminalFileLink("~/Makefile", "", protectedPaths, root)?.kind).toBe("text");
    expect(resolveTerminalFileLink("~", "", protectedPaths, root)?.kind).toBe("dir");
    expect(resolveTerminalFileLink("custom-tool", root, protectedPaths, root)?.kind).toBe("executable");
    expect(resolveTerminalFileLink("manual.pdf", root, protectedPaths, root)?.kind).toBe("pdf");
    expect(resolveTerminalFileLink("showcase.mp4", root, protectedPaths, root)?.kind).toBe("video");
    expect(resolveTerminalFileLink("theme.wav", root, protectedPaths, root)?.kind).toBe("audio");
    expect(resolveTerminalFileLink("shot.png", root, protectedPaths, root)?.kind).toBe("image");
    expect(resolveTerminalFileLink("deploy.sh", root, protectedPaths, root)?.kind).toBe("executable");
    expect(resolveTerminalFileLink("docs", root, protectedPaths, root)?.kind).toBe("dir");
    expect(resolveTerminalFileLink(".ssh/id_rsa", root, protectedPaths, root)).toMatchObject({
      exists: true,
      blocked: true,
    });
    expect(resolveTerminalFileLink("does-not-exist.md", root, protectedPaths, root)).toBeNull();
    expect(resolveTerminalFileLink("bad\0path", root, protectedPaths, root)).toBeNull();
    expect(resolveTerminalFileLink("file://remote.invalid/etc/passwd", root, protectedPaths, root)).toBeNull();

    const batch = resolveTerminalFileLinks(["docs/joint-plan.md", "missing.txt", "theme.wav"], root, protectedPaths, root);
    expect(batch.map((item) => item.kind)).toEqual(["markdown", "audio"]);

    expect(ancestorDirsForReveal(root, mdFile)).toEqual([docsDir]);
    expect(ancestorDirsForReveal(root, root)).toEqual([]);
    expect(ancestorDirsForReveal(root, path.join(os.tmpdir(), "outside.txt"))).toBeNull();
  });

  it("reads bounded previews for markdown, text, images, audio, and refuses protected files", () => {
    const root = makeTempDir();
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir);
    const mdFile = path.join(root, "notes.md");
    const bigText = path.join(root, "huge.txt");
    const imgFile = path.join(root, "pixel.png");
    const pdfFile = path.join(root, "doc.pdf");
    const secretFile = path.join(root, ".env");
    fs.writeFileSync(mdFile, "# Hello\n\nBody text");
    fs.writeFileSync(bigText, "a".repeat(300 * 1024));
    fs.writeFileSync(imgFile, Buffer.from([1, 2, 3, 4]));
    fs.writeFileSync(pdfFile, "%PDF-1.4");
    fs.writeFileSync(secretFile, "TOKEN=123");

    expect(readFilePreview(mdFile, [secretFile], root)).toMatchObject({
      kind: "markdown",
      name: "notes.md",
      text: "# Hello\n\nBody text",
      truncated: false,
    });
    const big = readFilePreview(bigText, [secretFile], root);
    expect(big.kind).toBe("text");
    expect(big.truncated).toBe(true);
    expect(big.text?.length).toBe(256 * 1024);

    const img = readFilePreview(imgFile, [secretFile], root);
    expect(img.kind).toBe("image");
    expect(img.mime).toBe("image/png");
    expect(img.bytes?.length).toBe(4);
    expect(img.tooLarge).toBe(false);

    expect(readFilePreview(subDir, [secretFile], root)).toMatchObject({ kind: "dir", name: "sub" });
    expect(readFilePreview(pdfFile, [secretFile], root)).toMatchObject({ kind: "pdf", mime: "application/pdf", name: "doc.pdf" });
    expect(readFilePreview(secretFile, [secretFile], root)).toMatchObject({ blocked: true });
    expect(() => readFilePreview("relative/path.md", [], root)).toThrow();
    expect(() => readFilePreview(path.join(root, "nope.md"), [], root)).toThrow();
  });

  it("persists and normalizes terminal link settings in config store", () => {
    const root = makeTempDir();
    const store = new Store(path.join(root, "config"), path.join(root, "data"));
    const defaults = defaultSettings();
    expect(defaults.terminalLocalLinkTarget).toBe("dock");
    expect(defaults.terminalWebLinkTarget).toBe("system");
    expect(defaults.terminalFileLinkTarget).toBe("preview");
    expect(defaults.terminalCtrlClickLinks).toBe(false);

    store.writeSettings({
      ...defaults,
      terminalLocalLinkTarget: "browser",
      terminalWebLinkTarget: "dock",
      terminalFileLinkTarget: "folder",
      terminalCtrlClickLinks: true,
    });
    const reloaded = store.readSettings();
    expect(reloaded.terminalLocalLinkTarget).toBe("browser");
    expect(reloaded.terminalWebLinkTarget).toBe("dock");
    expect(reloaded.terminalFileLinkTarget).toBe("folder");
    expect(reloaded.terminalCtrlClickLinks).toBe(true);
  });
});
