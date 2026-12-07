// The notices for the open-source code VibeForge ships: every package Vite bundles into dist and
// dist-electron or that runs from node_modules, with its licence text, written to
// dist/THIRD-PARTY-LICENSES.txt by the build (vite.config.mts). Electron is left out: its own
// archive carries its licences. Syncthing's are beside its binary in vendor/syncthing.

import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{ name: string, version: string, license: string, text: string }} Notice
 */

/** Packages left out of the walk, with all that only they need. */
const LEFT_OUT = new Set(["electron"]);

/**
 * Work that isn't an npm package but that parts of VibeForge were written after, credited with its
 * licence: the phone's Remote Screen follows Mobile Remote's design.
 * @type {Notice[]}
 */
const CREDITS = [
  {
    name: "Mobile Remote (https://github.com/maxamillionthieme-a11y/mobile-remote)",
    version: "",
    license: "MIT",
    text: [
      "The phone page's Remote Screen (its RFB client, touch gestures, extra keys and wayvnc options)",
      "was written after Mobile Remote's design.",
      "",
      "MIT License",
      "",
      "Copyright (c) 2026 Max T Media",
      "",
      "Permission is hereby granted, free of charge, to any person obtaining a copy",
      'of this software and associated documentation files (the "Software"), to deal',
      "in the Software without restriction, including without limitation the rights",
      "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
      "copies of the Software, and to permit persons to whom the Software is",
      "furnished to do so, subject to the following conditions:",
      "",
      "The above copyright notice and this permission notice shall be included in all",
      "copies or substantial portions of the Software.",
      "",
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
      "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
      "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
      "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
      "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
      "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
      "SOFTWARE.",
    ].join("\n"),
  },
];

/**
 * A package's own licence file, as text; empty when it ships none.
 * @param {string} dir
 */
function licenceFile(dir) {
  const names = fs.readdirSync(dir).filter((name) => /^(licen[sc]e|copying)(\.|$)/i.test(name));
  names.sort();
  return names.length ? fs.readFileSync(path.join(dir, names[0]), "utf8").trim() : "";
}

/**
 * Every package the app's dependencies bring in (package.json's `dependencies`, and theirs), in
 * name order. A package without a licence file takes the text of one from the same project with
 * the same licence (xterm's add-ons ship without theirs).
 * @param {string} root the checkout, with node_modules installed
 * @returns {Notice[]}
 */
export function collectNotices(root) {
  /** @type {Map<string, Notice & { scope: string }>} */
  const found = new Map();
  /** @param {string} name */
  const walk = (name) => {
    if (LEFT_OUT.has(name) || found.has(name)) return;
    const dir = path.join(root, "node_modules", name);
    const manifest = path.join(dir, "package.json");
    if (!fs.existsSync(manifest)) throw new Error(`${name} is a dependency but isn't in node_modules. Run npm ci first.`);
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
    found.set(name, {
      name,
      version: String(pkg.version ?? ""),
      license: typeof pkg.license === "string" ? pkg.license : "",
      text: licenceFile(dir),
      scope: name.startsWith("@") ? name.split("/")[0] : "",
    });
    for (const dep of Object.keys(pkg.dependencies ?? {})) walk(dep);
  };
  const top = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  for (const name of Object.keys(top.dependencies ?? {})) walk(name);
  const all = [...found.values()];
  for (const item of all) {
    if (item.text) continue;
    const kin = all.find((other) => other.text && other.scope && other.scope === item.scope && other.license === item.license);
    if (!kin) throw new Error(`${item.name} ships no licence file, and nothing from the same project has one to stand in.`);
    item.text = kin.text;
  }
  return all.map(({ name, version, license, text }) => ({ name, version, license, text })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The whole notices file.
 * @param {string} root
 */
export function thirdPartyNotices(root) {
  const line = "=".repeat(78);
  const parts = [
    "VibeForge includes the open-source work listed here, each under its own licence.",
    "Electron's licences are in its own folder, and Syncthing's are beside its binary.",
    "",
  ];
  for (const item of [...collectNotices(root), ...CREDITS]) {
    parts.push(line, `${item.name}${item.version ? ` ${item.version}` : ""}${item.license ? ` (${item.license})` : ""}`, line, "", item.text, "");
  }
  return `${parts.join("\n")}\n`;
}
