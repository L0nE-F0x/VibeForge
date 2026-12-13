/** Positions are always pixels in a particular capture, or CSS pixels for Electron views. */
export interface VisibleLabel {
  label: string;
  x: number;
  y: number;
  confidence?: number;
}

/** Match an entire label. Do not pick the first of multiple matches, even if one looks clearer. */
export function uniqueLabel(items: readonly VisibleLabel[], query: string): VisibleLabel {
  const normalize = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ")
    // Tesseract can emit each character in a Chinese or Japanese label as a separate word.
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, "$1")
    .toLowerCase();
  const wanted = normalize(query);
  const matches = items.filter(item => normalize(item.label) === wanted);
  if (!wanted || matches.length !== 1 || (matches[0].confidence ?? 100) < 75) {
    throw new Error("I couldn't identify one clear match for that label. Nothing was clicked.");
  }
  return matches[0];
}

/** Tesseract TSV gives line and word boxes in one pass. Keep separated controls distinct.
 * A low-confidence word disqualifies its entire label for direct input. Retain duplicates.
 */
export function ocrLabels(tsv: string, width: number, height: number): VisibleLabel[] {
  const labels: VisibleLabel[] = [];
  let line: { id: string; text: string; left: number; top: number; right: number; bottom: number; confidence: number } | undefined;
  const flush = () => {
    if (!line) return;
    labels.push({
      label: line.text, x: Math.floor((line.left + line.right) / 2), y: Math.floor((line.top + line.bottom) / 2),
      confidence: line.confidence,
    });
    line = undefined;
  };
  for (const row of tsv.split(/\r?\n/)) {
    if (!row.startsWith("5\t")) continue;
    const fields = row.split("\t");
    const id = fields.slice(1, 5).join("/");
    const [left, top, w, h, confidence] = fields.slice(6, 11).map(Number);
    const text = fields[11]?.trim();
    if (!text || ![left, top, w, h].every(Number.isInteger) || !Number.isFinite(confidence) ||
        left < 0 || top < 0 || w <= 0 || h <= 0 || left + w > width || top + h > height) continue;
    if (line && (id !== line.id || left - line.right > Math.max(12, h * 1.6))) flush();
    if (!line) {
      line = { id, text, left, top, right: left + w, bottom: top + h, confidence };
    } else {
      line.text += " " + text;
      line.top = Math.min(line.top, top);
      line.left = Math.min(line.left, left);
      line.right = Math.max(line.right, left + w);
      line.bottom = Math.max(line.bottom, top + h);
      line.confidence = Math.min(line.confidence, confidence);
    }
  }
  flush();
  return labels;
}
