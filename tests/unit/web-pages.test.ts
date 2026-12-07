import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readableText, type ReadablePage } from "../../src/core/web.js";

// Pages written the ways pages are (a manual, a blog post with sloppy tags, bare body text, a
// fragment, a too-short <main>), each with what 3.24.0's reader made of it. That reader started
// over from every "<"; the one that reads each character once has to read ordinary pages the same.
const pages = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "web-pages.json"), "utf8")) as Record<string, { html: string; read: ReadablePage }>;

describe("ordinary pages read as they were before", () => {
  for (const [name, page] of Object.entries(pages)) {
    it(name, () => {
      expect(readableText(page.html, `https://site.example/docs/${name}.html`)).toEqual(page.read);
    });
  }
});
