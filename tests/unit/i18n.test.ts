import { describe, expect, it } from "vitest";
import { applyToast } from "../../src/ui/apply-note.js";
import { de } from "../../src/ui/i18n/de.js";
import { en } from "../../src/ui/i18n/en.js";
import { es } from "../../src/ui/i18n/es.js";
import { fr } from "../../src/ui/i18n/fr.js";
import { LANGUAGES, loadLanguage, resolveLanguage, translate, translateCount, type Catalog, type Key, type Translator } from "../../src/ui/i18n/index.js";
import { ja } from "../../src/ui/i18n/ja.js";
import { pt } from "../../src/ui/i18n/pt.js";
import { zh } from "../../src/ui/i18n/zh.js";

const catalogs: Record<string, Catalog> = { de, es, fr, pt, ja, zh };
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
const count = (text: string, mark: string) => text.split(mark).length - 1;

describe("translations", () => {
  it("offers every catalog in the picker", () => {
    expect(LANGUAGES.map((language) => language.code).sort()).toEqual(["en", ...Object.keys(catalogs)].sort());
  });

  it("keep the English placeholders and markup in every language", () => {
    for (const [code, catalog] of Object.entries(catalogs)) {
      for (const key of Object.keys(en) as Key[]) {
        const source = en[key];
        const text = catalog[key];
        expect(text.trim(), `${code} ${key} is empty`).not.toBe("");
        expect(placeholders(text), `${code} ${key} placeholders`).toEqual(placeholders(source));
        expect(count(text, "**") % 2, `${code} ${key} bold markers`).toBe(0);
        expect(count(text, "`") % 2, `${code} ${key} keycap markers`).toBe(0);
        if (count(source, "**")) expect(count(text, "**"), `${code} ${key} keeps its bold`).toBeGreaterThan(0);
      }
    }
  });

  it("picks the setting, else the first system language it has, else English", () => {
    expect(resolveLanguage("system", ["de-DE", "en-US"])).toBe("de");
    expect(resolveLanguage("system", ["nl-NL", "pt-BR"])).toBe("pt");
    expect(resolveLanguage("system", ["zh-TW"])).toBe("zh");
    expect(resolveLanguage("system", ["nl-NL"])).toBe("en");
    expect(resolveLanguage("system", [])).toBe("en");
    expect(resolveLanguage("fr", ["de-DE"])).toBe("fr");
    expect(resolveLanguage("xx", ["de-DE"])).toBe("en");
  });

  it("fills placeholders and chooses the plural form each language uses", async () => {
    // Only English is there from the start; the others load when chosen.
    expect(translateCount("de", "code.running", 1)).toBe("1 terminal running");
    await Promise.all((["de", "fr", "ja"] as const).map((code) => loadLanguage(code)));
    expect(translate("en", "help.updateTo", { version: "0.3.0" })).toBe("Update to 0.3.0");
    expect(translate("en", "help.updateTo")).toBe("Update to {version}");
    expect(translateCount("en", "code.running", 1)).toBe("1 terminal running");
    expect(translateCount("en", "code.running", 3)).toBe("3 terminals running");
    expect(translateCount("de", "code.running", 1)).toBe("1 Terminal läuft");
    expect(translateCount("de", "code.running", 2)).toBe("2 Terminals laufen");
    // French treats 0 as singular; Japanese has one form for every number.
    expect(translateCount("fr", "code.running", 0)).toBe("0 terminal en cours");
    expect(translateCount("ja", "code.running", 1)).toBe("1 個のターミナルが稼働中");
  });

  it("formats Apply toasts for pulled, already-merged, normal, conflicted and left-files results", () => {
    const t: Translator = Object.assign(
      (key: Key, values?: Record<string, string | number>) => translate("en", key, values),
      {
        language: "en" as const,
        count: (base: Parameters<typeof translateCount>[1], n: number, values?: Record<string, string | number>) => translateCount("en", base, n, values),
      },
    );
    expect(applyToast(t, { files: ["a.txt"], conflicts: [], pulled: { branch: "main", upstream: "origin/main" } }, "VibeForge", "/home/me")).toEqual({
      tone: "success",
      title: "Pulled into VibeForge",
      body: "Already merged on origin/main; fast-forwarded main. The copy is gone.",
    });
    expect(applyToast(t, { files: ["a.txt"], conflicts: [], pulled: { branch: "main", upstream: "origin/main", alreadyUpToDate: true } }, "VibeForge", "/home/me")).toEqual({
      tone: "success",
      title: "Already in VibeForge",
      body: "main already has these changes. The copy is gone.",
    });
    expect(
      applyToast(t, { files: ["a.txt"], conflicts: [], pulled: { branch: "main", upstream: "origin/main" }, left: { folder: "/home/me/wt", files: ["notes/"] } }, "VibeForge", "/home/me"),
    ).toMatchObject({ tone: "info", title: "Pulled into VibeForge; the copy stays" });
    expect(applyToast(t, { files: [], conflicts: [] }, "VibeForge", "/home/me")).toEqual({
      tone: "info",
      title: "The copy had no changes, so it was removed",
    });
    expect(applyToast(t, { files: ["a.txt"], conflicts: [], stayed: 2 }, "VibeForge", "/home/me")).toEqual({
      tone: "success",
      title: "Applied to VibeForge; the copy stays",
      body: "1 file applied, not committed yet. 2 files stayed in the copy.",
    });
    expect(applyToast(t, { files: [], conflicts: [], stayed: 1 }, "VibeForge", "/home/me")).toEqual({
      tone: "info",
      title: "1 file stayed in the copy.",
    });
    // Markers from an earlier Apply still in a file: never "already applied, so it was removed".
    expect(applyToast(t, { files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 }, "VibeForge", "/home/me")).toEqual({
      tone: "error",
      title: "Not applied: conflict markers to resolve first",
      body: "Conflict markers from an earlier Apply are still in a.txt, so nothing more was written there. Resolve them in the workspace, then Apply again; the copy stays until then.",
    });
    expect(applyToast(t, { files: ["b.txt", "c.txt"], conflicts: ["c.txt", "a.txt"], kept: [], unresolved: ["a.txt"] }, "VibeForge", "/home/me")).toEqual({
      tone: "error",
      title: "Applied, with conflicts to resolve",
      body: "c.txt changed in the workspace too. They now have conflict markers; the copy stays until you discard it. Discarding it won't remove the markers. Conflict markers from an earlier Apply are still in a.txt, so nothing more was written there. Resolve them in the workspace, then Apply again; the copy stays until then.",
    });
  });
});
