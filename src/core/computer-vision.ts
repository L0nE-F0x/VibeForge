import { deflateSync } from "node:zlib";

export interface VisibleLabelSpan {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  left: number;
  top: number;
  confidence: number;
}

/** Positions are always pixels in a particular capture, or CSS pixels for Electron views. */
export interface VisibleLabel {
  label: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  left?: number;
  top?: number;
  confidence?: number;
  spans?: VisibleLabelSpan[];
}

export interface LabelDisambiguator {
  nth?: number | "last";
  near?: string;
  pos?: "top" | "bottom" | "left" | "right";
}

const MIN_WORD_CONFIDENCE = 55;
const MIN_LABEL_CONFIDENCE = 75;
const MIN_FUZZY_CONFIDENCE = 80;
const SEPARATOR_GLYPH = /^[|•·/›»‹«—–-]+$/;

function normalizeLabel(s: string): string {
  // Most controls are already single-spaced ASCII. Avoid a Unicode normalization and
  // two replacements for every visible control in that common case.
  if (!/[^ -~]|^ | $|  /.test(s)) return s.toLowerCase();
  return s
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    // Tesseract can emit each character in a Chinese or Japanese label as a separate word.
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, "$1")
    .toLowerCase();
}

function stripDecorative(normalized: string): string {
  if (/^[+-]\s*\p{Nd}/u.test(normalized)) return normalized;
  return normalized
    .replace(/^[\u2022\u2023\u25e6\u2043\u2219\u2500-\u27bf\u2190-\u21ff\u{1f300}-\u{1faff}+*•·›»‹«>←→↑↓×✕✓✔✗✘….,:;!?_-]+/gu, "")
    .replace(/[\u2022\u2023\u25e6\u2043\u2219\u2500-\u27bf\u2190-\u21ff\u{1f300}-\u{1faff}•·›»>….\s]+$/gu, "")
    .trim();
}

const foldOcrHomoglyphs = (s: string) =>
  s
    .replace(/[|!¡1il]/g, "l")
    .replace(/[0o]/g, "o")
    .replace(/rn/g, "m");

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      if (a.length > b.length) i += 1;
      else if (b.length > a.length) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

function weightedConfidence(spans: readonly VisibleLabelSpan[]): number {
  let minConf = 100;
  let weightSum = 0;
  let confSum = 0;
  for (const s of spans) {
    if (s.confidence < minConf) minConf = s.confidence;
    const weight = Math.max(1, s.text.length);
    weightSum += weight;
    confSum += s.confidence * weight;
  }
  const weighted = weightSum > 0 ? Math.round(confSum / weightSum) : 0;
  return minConf < MIN_WORD_CONFIDENCE ? Math.min(minConf, weighted) : weighted;
}

function isToolbarSplit(spans: readonly VisibleLabelSpan[], index: number, allTitleCaseToolbar: boolean): boolean {
  if (index <= 0 || index >= spans.length) return true;
  const prev = spans[index - 1];
  const cur = spans[index];
  if (SEPARATOR_GLYPH.test(prev.text) || SEPARATOR_GLYPH.test(cur.text)) return true;
  const avgH = (prev.h + cur.h) / 2;
  const gap = cur.left - (prev.left + prev.w);
  if (gap > Math.max(10, avgH * 0.65)) return true;
  return allTitleCaseToolbar;
}

/** Only build a bounding box for text that can actually win the query. A long menu used
 * to allocate every possible slice and repeatedly sum/scan all its words (cubic work). */
function visitToolbar(
  spans: readonly VisibleLabelSpan[],
  maxLength: number,
  visit: (text: string, start: number, end: number) => void,
): void {
  const nonSep = spans.filter((s) => !SEPARATOR_GLYPH.test(s.text));
  const titleCase = nonSep.length >= 3 && nonSep.every((s) => /^\p{Lu}/u.test(s.text));
  for (let i = 0; i < spans.length; i++) {
    if (SEPARATOR_GLYPH.test(spans[i].text) || !isToolbarSplit(spans, i, titleCase)) continue;
    let phrase = "";
    for (let j = i; j < spans.length; j++) {
      if (SEPARATOR_GLYPH.test(spans[j].text)) break;
      if (i === 0 && j === spans.length - 1) break;
      phrase = phrase ? phrase + " " + spans[j].text : spans[j].text;
      const normalized = normalizeLabel(phrase);
      // The inner text can only grow. Leave room for a one-edit OCR miss or two homoglyphs.
      if (normalized.length > maxLength && stripDecorative(normalized).length > maxLength) break;
      if (isToolbarSplit(spans, j + 1, titleCase)) visit(normalized, i, j + 1);
    }
  }
}

function toolbarLabel(spans: VisibleLabelSpan[]): VisibleLabel {
  const left = Math.min(...spans.map((s) => s.left));
  const top = Math.min(...spans.map((s) => s.top));
  const right = Math.max(...spans.map((s) => s.left + s.w));
  const bottom = Math.max(...spans.map((s) => s.top + s.h));
  return {
    label: spans.map((s) => s.text).join(" "),
    x: Math.floor((left + right) / 2),
    y: Math.floor((top + bottom) / 2),
    w: right - left,
    h: bottom - top,
    left,
    top,
    confidence: weightedConfidence(spans),
    spans,
  };
}

function readingOrder(items: readonly VisibleLabel[]): VisibleLabel[] {
  return [...items].sort((a, b) => {
    const rowDiff = Math.floor(a.y / 12) - Math.floor(b.y / 12);
    if (rowDiff !== 0) return rowDiff;
    return a.x - b.x;
  });
}

function formatAmbiguity(matches: readonly VisibleLabel[], query: string): string {
  const sorted = readingOrder(matches);
  const list = sorted
    .slice(0, 6)
    .map((m, idx) => `#${idx + 1} "${m.label}" at (${m.x}, ${m.y})`)
    .join(", ");
  const extra = sorted.length > 6 ? `, +${sorted.length - 6} more` : "";
  return `I couldn't identify one clear match for that label. Nothing was clicked. Found ${sorted.length} matches for "${query}": ${list}${extra}. Disambiguate with label:${query}#1..#${sorted.length} or options nth/near/pos.`;
}

function applyDisambiguator(
  matches: readonly VisibleLabel[],
  allItems: readonly VisibleLabel[],
  query: string,
  disambiguator?: LabelDisambiguator,
): VisibleLabel {
  if (matches.length === 0) {
    throw new Error(NO_LABEL);
  }
  let pool = [...matches];
  if (disambiguator?.pos && pool.length > 1) {
    const pos = disambiguator.pos;
    const sorted = [...pool].sort((a, b) =>
      pos === "top" ? a.y - b.y : pos === "bottom" ? b.y - a.y : pos === "left" ? a.x - b.x : b.x - a.x,
    );
    const metric = (item: VisibleLabel) => (pos === "top" || pos === "bottom" ? item.y : item.x);
    if (Math.abs(metric(sorted[0]) - metric(sorted[1])) > 4) {
      pool = [sorted[0]];
    }
  }
  if (disambiguator?.near) {
    const anchorQuery = normalizeLabel(disambiguator.near);
    const anchorStripped = stripDecorative(anchorQuery);
    const anchors = allItems.filter((item) => {
      if ((item.confidence ?? 100) < MIN_LABEL_CONFIDENCE) return false;
      const n = normalizeLabel(item.label);
      return n === anchorQuery || (anchorStripped.length >= 2 && stripDecorative(n) === anchorStripped);
    });
    // An explicit anchor is part of the request even if OCR found only one button.
    if (anchors.length !== 1) throw new Error(NO_LABEL);
    const anchor = anchors[0];
    const dist = (item: VisibleLabel) => Math.hypot(item.x - anchor.x, item.y - anchor.y);
    pool.sort((a, b) => dist(a) - dist(b));
    if (pool.length > 1 && dist(pool[1]) - dist(pool[0]) <= 4) throw new Error(formatAmbiguity(pool, query));
    pool = [pool[0]];
  }
  if (disambiguator?.nth !== undefined) {
    const sorted = readingOrder(pool);
    if (disambiguator.nth === "last") return sorted[sorted.length - 1];
    if (Number.isInteger(disambiguator.nth) && disambiguator.nth >= 1 && disambiguator.nth <= sorted.length) return sorted[disambiguator.nth - 1];
    throw new Error(formatAmbiguity(sorted, query));
  }
  if (pool.length !== 1) {
    throw new Error(formatAmbiguity(pool, query));
  }
  return pool[0];
}

const NO_LABEL = "I couldn't identify one clear match for that label. Nothing was clicked.";

function ocrSlip(candidate: string, wanted: string, folded: string, confidence: number | undefined): boolean {
  // The DOM gives us authoritative text, not OCR. A typo must never select a different real control.
  if (confidence === undefined || confidence < MIN_LABEL_CONFIDENCE || candidate.length < 4 || wanted.length < 4) return false;
  if (Math.abs(candidate.length - wanted.length) > 2) return false;
  // Preserve explicit identifiers, e.g. "Project 10" must not click "Project 11".
  const numbers = wanted.match(/[+−-]?\p{Nd}+/gu);
  if (numbers && numbers.join("/") !== candidate.match(/[+−-]?\p{Nd}+/gu)?.join("/")) return false;
  if (foldOcrHomoglyphs(candidate) === folded) {
    let diffs = Math.abs(candidate.length - wanted.length);
    for (let k = 0; k < Math.min(candidate.length, wanted.length); k++) {
      if (candidate[k] !== wanted[k]) diffs++;
    }
    return diffs <= 2;
  }
  if (!numbers && /\p{Nd}/u.test(candidate)) return false;
  return wanted.length >= 5 && confidence >= MIN_FUZZY_CONFIDENCE && editDistanceAtMostOne(candidate, wanted);
}

/**
 * Match a label across full labels, tight-toolbar sub-spans, decorative-stripped labels,
 * and bounded 1-char OCR slips. Refuses weak (<75) or ambiguous matches unless disambiguated
 * via `#N`/`#last`, `nth`, `near`, or `pos`.
 */
export function uniqueLabel(
  items: readonly VisibleLabel[],
  query: string,
  disambiguator?: LabelDisambiguator,
  anchorOnly?: readonly VisibleLabel[],
): VisibleLabel {
  let cleanQuery = query.trim();
  let effectiveDisambig = disambiguator ? { ...disambiguator } : undefined;
  const hash = /^(.+?)(?<!\s)#([1-9]\d{0,2}|last)$/i.exec(cleanQuery);
  if (hash && hash[1].trim()) {
    cleanQuery = hash[1].trim();
    if (effectiveDisambig?.nth === undefined) {
      effectiveDisambig = {
        ...effectiveDisambig,
        nth: hash[2].toLowerCase() === "last" ? "last" : Number(hash[2]),
      };
    }
  }

  const wanted = normalizeLabel(cleanQuery);
  if (!wanted) {
    throw new Error(NO_LABEL);
  }

  const pick = (matches: VisibleLabel[]) => {
    // Count all occurrences before checking confidence. Silently removing a weak first
    // occurrence would shift every ordinal and turn a duplicate into a unique match.
    const item = applyDisambiguator(matches, anchorOnly?.length ? [...items, ...anchorOnly] : items, cleanQuery, effectiveDisambig);
    if (!((item.confidence ?? 100) >= MIN_LABEL_CONFIDENCE)) throw new Error(NO_LABEL);
    return item;
  };
  const exact: VisibleLabel[] = [];
  const normalized: string[] = [];
  for (const item of items) {
    const name = normalizeLabel(item.label);
    normalized.push(name);
    if (name === wanted) exact.push(item);
  }
  if (exact.length) return pick(exact);

  const stripped = stripDecorative(wanted);
  const needle = stripped || wanted;
  const folded = foldOcrHomoglyphs(needle);
  const subExact: VisibleLabel[] = [];
  const decorated: VisibleLabel[] = [];
  const subDecorated: VisibleLabel[] = [];
  const fuzzy: VisibleLabel[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const spans = item.spans;
    if (spans && spans.length > 1) {
      visitToolbar(spans, wanted.length + 2, (text, start, end) => {
        const clean = stripDecorative(text);
        const tier = text === wanted ? subExact : stripped.length >= 2 && clean === stripped ? subDecorated : fuzzy;
        // Reject impossible candidates before slicing or computing their actual confidence.
        if (tier === fuzzy && !ocrSlip(clean || text, needle, folded, 100)) return;
        const part = toolbarLabel(spans.slice(start, end));
        if (tier !== fuzzy || ocrSlip(clean || text, needle, folded, part.confidence)) tier.push(part);
      });
    }
    if (subExact.length) continue;
    const clean = stripDecorative(normalized[i]);
    if (stripped.length >= 2 && clean === stripped) decorated.push(item);
    else if (!decorated.length && ocrSlip(clean || normalized[i], needle, folded, item.confidence)) fuzzy.push(item);
  }
  if (subExact.length) return pick(subExact);
  if (decorated.length) return pick(decorated);
  if (subDecorated.length) return pick(subDecorated);
  return pick(fuzzy);
}

/**
 * Tesseract TSV gives line and word boxes in one pass. Keeps separated controls distinct,
 * preserves full bounding boxes + word spans for toolbar sub-span matching, and scores
 * multi-word phrases with length-weighted confidence (per-word floor >= 55).
 */
export function ocrLabels(tsv: string, width: number, height: number): VisibleLabel[] {
  const labels: VisibleLabel[] = [];
  let line: { id: string; spans: VisibleLabelSpan[]; left: number; top: number; right: number; bottom: number } | undefined;
  const flush = () => {
    if (!line) return;
    labels.push({
      label: line.spans.map((s) => s.text).join(" "),
      x: Math.floor((line.left + line.right) / 2),
      y: Math.floor((line.top + line.bottom) / 2),
      w: line.right - line.left,
      h: line.bottom - line.top,
      left: line.left,
      top: line.top,
      confidence: weightedConfidence(line.spans),
      spans: line.spans,
    });
    line = undefined;
  };
  for (const row of tsv.split(/\r?\n/)) {
    if (!row.startsWith("5\t")) continue;
    const fields = row.split("\t");
    const id = fields.slice(1, 5).join("/");
    const [left, top, w, h, confidence] = fields.slice(6, 11).map(Number);
    const text = fields[11]?.trim();
    if (
      !text ||
      ![left, top, w, h].every(Number.isInteger) ||
      !Number.isFinite(confidence) ||
      left < 0 ||
      top < 0 ||
      w <= 0 ||
      h <= 0 ||
      left + w > width ||
      top + h > height
    ) {
      continue;
    }
    if (line && (id !== line.id || left - line.right > Math.max(12, h * 1.6))) flush();
    const span: VisibleLabelSpan = {
      text,
      x: Math.floor(left + w / 2),
      y: Math.floor(top + h / 2),
      w,
      h,
      left,
      top,
      confidence,
    };
    if (!line) {
      line = { id, spans: [span], left, top, right: left + w, bottom: top + h };
    } else {
      line.spans.push(span);
      line.top = Math.min(line.top, top);
      line.left = Math.min(line.left, left);
      line.right = Math.max(line.right, left + w);
      line.bottom = Math.max(line.bottom, top + h);
    }
  }
  flush();
  return labels;
}

/** Scales OCR label coordinates & boxes (e.g. dividing by 2 after 2x OCR upscaling). */
export function scaleVisibleLabels(labels: readonly VisibleLabel[], factor: number): VisibleLabel[] {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return [...labels];
  return labels.map((item) => ({
    ...item,
    x: Math.round(item.x * factor),
    y: Math.round(item.y * factor),
    ...(item.w !== undefined ? { w: Math.max(1, Math.round(item.w * factor)) } : {}),
    ...(item.h !== undefined ? { h: Math.max(1, Math.round(item.h * factor)) } : {}),
    ...(item.left !== undefined ? { left: Math.round(item.left * factor) } : {}),
    ...(item.top !== undefined ? { top: Math.round(item.top * factor) } : {}),
    ...(item.spans
      ? {
          spans: item.spans.map((s) => ({
            ...s,
            x: Math.round(s.x * factor),
            y: Math.round(s.y * factor),
            w: Math.max(1, Math.round(s.w * factor)),
            h: Math.max(1, Math.round(s.h * factor)),
            left: Math.round(s.left * factor),
            top: Math.round(s.top * factor),
          })),
        }
      : {}),
  }));
}

/** Reads exact pixel width & height from a PNG IHDR chunk without decoding the image. */
export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height || width > 32768 || height > 32768) return null;
  return { width, height };
}

export interface PpmHeader {
  width: number;
  height: number;
  maxVal: number;
  dataOffset: number;
}

/** Parses a binary P6 PPM header, returning exact image dimensions and pixel byte offset. */
export function parsePpmP6(buf: Buffer): PpmHeader | null {
  if (buf.length < 11 || buf[0] !== 0x50 || buf[1] !== 0x36) return null; // "P6"
  let i = 2;
  const tokens: number[] = [];
  const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  while (tokens.length < 3 && i < buf.length) {
    while (i < buf.length) {
      if (isWs(buf[i])) {
        i += 1;
      } else if (buf[i] === 0x23) {
        // '#' comment to end of line
        while (i < buf.length && buf[i] !== 0x0a) i += 1;
      } else {
        break;
      }
    }
    const start = i;
    while (i < buf.length && !isWs(buf[i]) && buf[i] !== 0x23) i += 1;
    if (i === start) return null;
    const num = Number(buf.subarray(start, i).toString("ascii"));
    if (!Number.isInteger(num) || num <= 0) return null;
    tokens.push(num);
  }
  if (tokens.length !== 3 || i >= buf.length || !isWs(buf[i])) return null;
  const [width, height, maxVal] = tokens;
  // Account for a CRLF header without consuming a leading LF-valued pixel after a bare CR.
  const crlf = buf[i] === 13 && buf[i + 1] === 10 && buf.length === i + 2 + width * height * 3;
  const dataOffset = i + (crlf ? 2 : 1);
  if (maxVal > 255 || width > 32768 || height > 32768) return null;
  if (buf.length < dataOffset + width * height * 3) return null;
  return { width, height, maxVal, dataOffset };
}

export interface PreprocessedOcrImage {
  pgm: Buffer;
  rawWidth: number;
  rawHeight: number;
  width: number;
  height: number;
  meanLuminance: number;
  inverted: boolean;
  scaleFactor: number;
}

/**
 * Pure Node Buffer OCR preprocessor for `grim -t ppm -`:
 * - Converts RGB P6 to BT.601 grayscale
 * - Detects dark-mode themes (`meanLuminance < 128`) and auto-inverts to dark-on-light for Tesseract LSTM
 * - Upscales narrow captures (`width < 900`) by 2x with bilinear filtering for small UI fonts
 * - Outputs a compact P5 binary PGM buffer suitable for piping straight to `tesseract stdin stdout`
 */
export function preprocessPpmForOcr(ppm: Buffer): PreprocessedOcrImage | null {
  const header = parsePpmP6(ppm);
  if (!header) return null;
  const { width, height, dataOffset } = header;
  const pixelCount = width * height;
  const scaleFactor = width < 900 && height <= 2048 ? 2 : 1;
  const outWidth = width * scaleFactor;
  const outHeight = height * scaleFactor;
  const pgmHeader = `P5\n${outWidth} ${outHeight}\n255\n`;
  // Every byte is written below. Wide windows convert directly into the final stdin buffer.
  const pgm = Buffer.allocUnsafe(pgmHeader.length + outWidth * outHeight);
  pgm.write(pgmHeader, "ascii");
  const pixels = pgm.subarray(pgmHeader.length);
  const gray = scaleFactor === 1 ? pixels : Buffer.allocUnsafe(pixelCount);
  let sum = 0;
  let src = dataOffset;
  for (let p = 0; p < pixelCount; p++) {
    const lum = (77 * ppm[src] + 150 * ppm[src + 1] + 29 * ppm[src + 2]) >> 8;
    gray[p] = lum;
    sum += lum;
    src += 3;
  }
  const meanLuminance = sum / pixelCount;
  const inverted = meanLuminance < 128;
  if (inverted) {
    for (let p = 0; p < pixelCount; p++) gray[p] = 255 - gray[p];
  }

  if (scaleFactor === 2) {
    // Emit an entire 2x2 tile per source pixel. Round horizontally first, exactly as
    // in the separable bilinear filter, and replicate the bottom/right edge pixels.
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const next = Math.min(y + 1, height - 1) * width;
      let dst = 2 * y * outWidth;
      for (let x = 0; x < width; x++, dst += 2) {
        const right = Math.min(x + 1, width - 1);
        const a = gray[row + x];
        const b = gray[next + x];
        const top = (a + gray[row + right]) >> 1;
        const bottom = (b + gray[next + right]) >> 1;
        pixels[dst] = a;
        pixels[dst + 1] = top;
        pixels[dst + outWidth] = (a + b) >> 1;
        pixels[dst + outWidth + 1] = (top + bottom) >> 1;
      }
    }
  }
  return {
    pgm,
    rawWidth: width,
    rawHeight: height,
    width: outWidth,
    height: outHeight,
    meanLuminance,
    inverted,
    scaleFactor,
  };
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  let crc = 0xffffffff;
  for (const buf of [tag, data]) {
    for (let i = 0; i < buf.length; i += 1) crc = PNG_CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

/** Pure-Node RGB P6 PPM -> PNG encoder (zero external binaries needed for cropped desktop zoom). */
export function ppmToPng(ppm: Buffer): Buffer | null {
  const header = parsePpmP6(ppm);
  if (!header) return null;
  const { width, height, dataOffset } = header;
  const rowBytes = width * 3;
  const raw = Buffer.allocUnsafe(height * (rowBytes + 1));
  let dst = 0;
  for (let y = 0; y < height; y += 1) {
    raw[dst] = 0; // filter type None
    dst += 1;
    const src = dataOffset + y * rowBytes;
    ppm.copy(raw, dst, src, src + rowBytes);
    dst += rowBytes;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw, { level: 1 })), pngChunk("IEND", Buffer.alloc(0))]);
}
