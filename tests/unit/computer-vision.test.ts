import { describe, expect, it } from "vitest";
import {
  ocrLabels,
  parsePpmP6,
  preprocessPpmForOcr,
  readPngDimensions,
  scaleVisibleLabels,
  uniqueLabel,
} from "../../src/core/computer-vision.js";

function makePpm(width: number, height: number, r: number, g: number, b: number, comment?: string): Buffer {
  const header = `P6\n${comment ? `# ${comment}\n` : ""}${width} ${height}\n255\n`;
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 3] = r;
    pixels[i * 3 + 1] = g;
    pixels[i * 3 + 2] = b;
  }
  return Buffer.concat([Buffer.from(header, "ascii"), pixels]);
}

describe("computer-vision OCR boxes, toolbar sub-spans, fuzzy matching, disambiguation, and PPM preprocessing", () => {
  it("preserves full bounding boxes, word spans, and length-weighted confidence in ocrLabels", () => {
    const tsv = [
      "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
      "5\t1\t1\t1\t1\t1\t100\t40\t60\t20\t96\tSettings",
      "5\t1\t1\t1\t1\t2\t164\t40\t8\t20\t60\t:",
      "5\t1\t1\t1\t2\t1\t100\t90\t40\t20\t98\tSave",
      "5\t1\t1\t1\t2\t2\t148\t90\t50\t20\t42\tdraft",
    ].join("\n");
    const labels = ocrLabels(tsv, 800, 600);
    expect(labels).toHaveLength(2);
    // "Settings" (len 8, conf 96) + ":" (len 1, conf 60 >= 55 floor) => weighted mean 92 >= 75
    expect(labels[0]).toMatchObject({
      label: "Settings :",
      left: 100,
      top: 40,
      w: 72,
      h: 20,
      x: 136,
      y: 50,
      confidence: 92,
    });
    expect(labels[0].spans).toHaveLength(2);
    // Word below 55 floor disqualifies entire phrase
    expect(labels[1].confidence).toBe(42);
    expect(() => uniqueLabel(labels, "Save draft")).toThrow("one clear match");
  });

  it("matches tight toolbar sub-spans while refusing partial clicks on regular multi-word buttons", () => {
    const toolbarTsv = [
      "5\t1\t1\t1\t1\t1\t10\t10\t30\t16\t96\tFile",
      "5\t1\t1\t1\t1\t2\t52\t10\t30\t16\t95\tEdit",
      "5\t1\t1\t1\t1\t3\t94\t10\t36\t16\t94\tView",
      "5\t1\t2\t1\t1\t1\t100\t80\t40\t20\t98\tSave",
      "5\t1\t2\t1\t1\t2\t150\t80\t50\t20\t95\tdraft",
    ].join("\n");
    const items = ocrLabels(toolbarTsv, 800, 600);
    expect(uniqueLabel(items, "File Edit View")).toMatchObject({ x: 70, y: 18 });
    expect(uniqueLabel(items, "Edit")).toMatchObject({ label: "Edit", x: 67, y: 18, w: 30, h: 16 });
    expect(uniqueLabel(items, "View")).toMatchObject({ label: "View", x: 112, y: 18, w: 36, h: 16 });
    // Regular multi-word button still refuses partial match
    expect(uniqueLabel(items, "Save draft")).toMatchObject({ x: 150, y: 90 });
    expect(() => uniqueLabel(items, "Save")).toThrow("one clear match");
  });

  it("supports decorative glyph stripping and bounded 1-char OCR-slip fuzzy matching", () => {
    const items = [
      { label: "⚙ Settings…", x: 50, y: 40, confidence: 92 },
      { label: "▶ De1ete", x: 200, y: 40, confidence: 90 },
      { label: "0pen File", x: 320, y: 40, confidence: 88 },
      { label: "Go", x: 400, y: 40, confidence: 95 },
    ];
    expect(uniqueLabel(items, "Settings")).toMatchObject({ x: 50, y: 40 });
    expect(uniqueLabel(items, "Delete")).toMatchObject({ x: 200, y: 40 });
    expect(uniqueLabel(items, "Open File")).toMatchObject({ x: 320, y: 40 });
    // Short (<4 char) labels never fuzzy-match
    expect(() => uniqueLabel(items, "G0")).toThrow("one clear match");
  });

  it("disambiguates duplicates via #N, #last, nth, near, and pos, and lists candidates on ambiguity", () => {
    const items = [
      { label: "Alpha", x: 60, y: 100, confidence: 95 },
      { label: "Delete", x: 200, y: 100, confidence: 95 },
      { label: "Beta", x: 60, y: 200, confidence: 95 },
      { label: "Delete", x: 200, y: 200, confidence: 95 },
      { label: "Gamma", x: 60, y: 300, confidence: 95 },
      { label: "Delete", x: 200, y: 300, confidence: 95 },
    ];
    expect(() => uniqueLabel(items, "Delete")).toThrow(/one clear match.*Found 3 matches.*#1 "Delete" at \(200, 100\).*#3 "Delete" at \(200, 300\)/);
    expect(uniqueLabel(items, "Delete#2")).toMatchObject({ x: 200, y: 200 });
    expect(uniqueLabel(items, "Delete#last")).toMatchObject({ x: 200, y: 300 });
    expect(uniqueLabel(items, "Delete", { nth: 1 })).toMatchObject({ x: 200, y: 100 });
    expect(uniqueLabel(items, "Delete", { near: "Beta" })).toMatchObject({ x: 200, y: 200 });
    expect(uniqueLabel(items, "Delete", { pos: "top" })).toMatchObject({ x: 200, y: 100 });
    expect(uniqueLabel(items, "Delete", { pos: "bottom" })).toMatchObject({ x: 200, y: 300 });
    expect(() => uniqueLabel(items, "Delete#9")).toThrow("one clear match");
  });

  it("parses P6 PPM headers, auto-inverts dark themes, 2x upscales narrow captures, and reads PNG IHDR dims", () => {
    const darkNarrow = makePpm(400, 200, 20, 24, 30, "synthetic dark window");
    const hdr = parsePpmP6(darkNarrow);
    expect(hdr).toMatchObject({ width: 400, height: 200, maxVal: 255 });
    const preDark = preprocessPpmForOcr(darkNarrow);
    expect(preDark).not.toBeNull();
    expect(preDark!.inverted).toBe(true);
    expect(preDark!.scaleFactor).toBe(2);
    expect(preDark!.width).toBe(800);
    expect(preDark!.height).toBe(400);
    expect(preDark!.pgm.subarray(0, 15).toString("ascii")).toBe("P5\n800 400\n255\n");
    // Dark background (~23) inverted to bright (~232)
    expect(preDark!.pgm[15]).toBeGreaterThan(220);

    const lightWide = makePpm(1000, 100, 240, 240, 240);
    const preLight = preprocessPpmForOcr(lightWide);
    expect(preLight).not.toBeNull();
    expect(preLight!.inverted).toBe(false);
    expect(preLight!.scaleFactor).toBe(1);
    expect(preLight!.width).toBe(1000);
    expect(preLight!.height).toBe(100);

    expect(parsePpmP6(Buffer.from("P5\n10 10\n255\n"))).toBeNull();
    expect(preprocessPpmForOcr(Buffer.from("invalid"))).toBeNull();

    const scaled = scaleVisibleLabels(
      [{ label: "Run", x: 200, y: 100, w: 80, h: 40, left: 160, top: 80, spans: [{ text: "Run", x: 200, y: 100, w: 80, h: 40, left: 160, top: 80, confidence: 95 }] }],
      0.5,
    );
    expect(scaled[0]).toMatchObject({ x: 100, y: 50, w: 40, h: 20, left: 80, top: 40 });
    expect(scaled[0].spans?.[0]).toMatchObject({ x: 100, y: 50, w: 40, h: 20 });

    const pngHeader = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(2560, 16);
    pngHeader.writeUInt32BE(1440, 20);
    expect(readPngDimensions(pngHeader)).toEqual({ width: 2560, height: 1440 });
    expect(readPngDimensions(Buffer.from([137, 80, 78, 71]))).toBeNull();
  });
});
