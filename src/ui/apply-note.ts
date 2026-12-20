import type { ApplyResult } from "../shared/api.js";
import { tildify } from "../shared/text.js";
import type { Translator } from "./i18n/index.js";
import { maskBranch, maskPath } from "./privacy.js";

/**
 * What an Apply that didn't go in cleanly left behind: files with conflict markers to resolve, files
 * left alone because an earlier Apply's markers are still in them, files kept as the workspace had
 * them (a binary, a file one side deleted, something in the way), and files that changed in the
 * workspace while Apply ran. Tasks and Maestro say it alike.
 */
export function applyConflictNote(t: Translator, result: { conflicts: string[]; kept?: string[]; unresolved?: string[]; changed?: string[] }): string {
  const kept = result.kept ?? [];
  const before = result.unresolved ?? [];
  const changed = result.changed ?? [];
  const marked = result.conflicts.filter((file) => !kept.includes(file) && !before.includes(file) && !changed.includes(file));
  return [
    marked.length ? t("tasks.applyConflictsBody", { files: marked.join(", ") }) : "",
    before.length ? t("tasks.applyUnresolvedBody", { files: before.join(", ") }) : "",
    kept.length ? t("tasks.applyKeptBody", { files: kept.join(", ") }) : "",
    changed.length ? t("tasks.applyChangedBody", { files: changed.join(", ") }) : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What a clean Apply left only in the copy because git ignores it: the first few names, and where the
 * copy is (masked in Streamer Mode, `hidden`).
 */
export function applyLeftNote(t: Translator, left: { folder: string; files: string[] }, home: string, hidden = false): string {
  const shown = left.files.slice(0, 6).join(", ");
  return t("tasks.appliedLeftBody", { files: left.files.length > 6 ? `${shown}, …` : shown, folder: hidden ? maskPath(left.folder, home) : tildify(left.folder, home) });
}

/**
 * The toast to show after Apply (for a task's or Viby's copy). `workspace` is its name as shown;
 * `hidden` (Streamer Mode) masks the folder and branches it names.
 */
export function applyToast(
  t: Translator,
  result: ApplyResult,
  workspace: string,
  home: string,
  hidden = false,
): { tone: "info" | "success" | "error"; title: string; body?: string } {
  const branchOf = (name: string) => (hidden ? maskBranch(name) : name);
  // Before "nothing to apply": with markers from an earlier Apply still in a file, nothing new may have come in, and the copy stays.
  if (result.conflicts.length) {
    const nothingNew = !result.files.length && result.conflicts.length === (result.unresolved?.length ?? 0);
    return { tone: "error", title: t(nothingNew ? "tasks.applyUnresolved" : "tasks.applyConflicts"), body: applyConflictNote(t, result) };
  }
  if (!result.files.length && !result.left && !result.stayed) return { tone: "info", title: t(result.already ? "tasks.applyAlready" : "tasks.applyNothing") };
  // Files left unticked keep the copy; the main process doesn't look for ignored files then.
  if (result.stayed) {
    if (!result.files.length) return { tone: "info", title: t.count("tasks.appliedPartialStayed", result.stayed) };
    return {
      tone: "success",
      title: t("tasks.appliedLeft", { workspace }),
      body: `${t.count("tasks.appliedPartialApplied", result.files.length)} ${t.count("tasks.appliedPartialStayed", result.stayed)}`,
    };
  }
  if (result.pulled) {
    const { alreadyUpToDate } = result.pulled;
    const branch = branchOf(result.pulled.branch);
    const upstream = branchOf(result.pulled.upstream);
    if (result.left) {
      return { tone: "info", title: t(alreadyUpToDate ? "tasks.alreadyMergedLeft" : "tasks.pulledLeft", { workspace }), body: applyLeftNote(t, result.left, home, hidden) };
    }
    return alreadyUpToDate
      ? { tone: "success", title: t("tasks.alreadyMerged", { workspace }), body: t("tasks.alreadyMergedBody", { branch }) }
      : { tone: "success", title: t("tasks.pulled", { workspace }), body: t("tasks.pulledBody", { branch, upstream }) };
  }
  if (result.left) return { tone: "info", title: t("tasks.appliedLeft", { workspace }), body: applyLeftNote(t, result.left, home, hidden) };
  return { tone: "success", title: t("tasks.applied", { workspace }), body: t.count("tasks.appliedBody", result.files.length) };
}
