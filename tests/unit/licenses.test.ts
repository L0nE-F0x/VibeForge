import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectNotices, thirdPartyNotices } from "../../scripts/licenses.mjs";

const root = path.resolve(import.meta.dirname, "../..");

describe("third-party licence notices", () => {
  const notices = collectNotices(root);
  const names = notices.map((item) => item.name);

  it("covers every dependency that ships, and what those bring in", () => {
    const top = Object.keys(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).dependencies);
    for (const name of top.filter((item) => item !== "electron")) expect(names, name).toContain(name);
    // Bundled only because something else needs them.
    for (const name of ["scheduler", "luxon"]) expect(names, name).toContain(name);
  });

  it("leaves Electron to its own archive", () => {
    expect(names).not.toContain("electron");
  });

  it("has a licence name and the licence's text for each", () => {
    for (const item of notices) {
      expect(item.license, item.name).toMatch(/^[A-Za-z0-9.+-]+$/);
      expect(item.text.length, item.name).toBeGreaterThan(200);
      expect(item.text, item.name).toMatch(/permission|licen[sc]e/i);
    }
  });

  it("gives a package without a licence file its project's", () => {
    // xterm's headless build and serialize add-on ship without theirs.
    const own = notices.filter((item) => item.name.startsWith("@xterm/") && fs.readdirSync(path.join(root, "node_modules", item.name)).some((name) => /^licen[sc]e/i.test(name)));
    const headless = notices.find((item) => item.name === "@xterm/headless");
    expect(headless?.text).toContain("The xterm.js authors");
    expect(own.map((item) => item.text)).toContain(headless?.text);
  });

  it("writes one file with every name in it, and the work Remote Screen was written after", () => {
    const text = thirdPartyNotices(root);
    for (const item of notices) expect(text).toContain(`${item.name} ${item.version} (${item.license})`);
    expect(text).toContain("Mobile Remote");
    expect(text).toContain("Copyright (c) 2026 Max T Media");
  });
});
