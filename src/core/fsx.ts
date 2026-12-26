import fs from "node:fs";
import path from "node:path";

export interface WriteOptions {
  /** File mode (defaults to `0o600` for VibeForge-owned files). Replaces an existing file's mode too. */
  mode?: number;
  /**
   * A folder another computer can put things in (one synced with a paired machine). The file is
   * written under it and nowhere else, and nothing found on the way is trusted: a symbolic link, or
   * anything else that isn't a folder, where a folder belongs is removed and a folder made in its
   * place, and a link where the file itself goes is replaced, never written through.
   */
  within?: string;
}

const ownWriteStamps = new Map<string, string>();
const ownDeletes = new Map<string, number>();

function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > 256) map.delete(map.keys().next().value as string);
}

/** Exact stat stamp for a regular file, or null when missing / not a file. */
export function fileStampKey(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
  } catch {
    return null;
  }
}

/** Record that VibeForge itself removed or stashed `file` so config watchers skip the matching delete event. */
export function noteOwnDelete(file: string): void {
  const full = path.resolve(file);
  ownWriteStamps.delete(full);
  rememberBounded(ownDeletes, full, Date.now());
}

/** Whether `file` on disk still holds the exact stat stamp of VibeForge's own atomic write (or a recent own delete). */
export function isUnchangedOwnWrite(file: string): boolean {
  const full = path.resolve(file);
  const stamp = fileStampKey(full);
  if (stamp !== null) return ownWriteStamps.get(full) === stamp;
  const now = Date.now();
  const direct = ownDeletes.get(full);
  if (direct !== undefined && now - direct < 1000) return true;
  const parent = ownDeletes.get(path.dirname(full));
  return parent !== undefined && now - parent < 1000;
}

/** How many links in a row are followed before a file is taken as it is (a loop of links, say). */
const MAX_LINKS = 40;

/**
 * Where a write to `file` lands: the file itself, or, when `file` is a symbolic link (GNU Stow, a
 * dotfiles repository), the file it points to, followed through every link. A link to a file that
 * isn't there yet points at where it will be.
 */
export function writeTarget(file: string): string {
  let target = path.resolve(file);
  for (let hops = 0; hops < MAX_LINKS; hops += 1) {
    let link: string;
    try {
      if (!fs.lstatSync(target).isSymbolicLink()) return target;
      link = fs.readlinkSync(target);
    } catch {
      return target;
    }
    target = path.resolve(path.dirname(target), link);
  }
  return path.resolve(file);
}

/**
 * Write through a temp file and rename, so a crash never leaves half a file behind. The temp file
 * reaches the disk before it takes the name, and the folder after, so a power cut leaves the old
 * file or the new one, never an empty one (about 10 ms on this machine's btrfs). A write that fails
 * (a full disk) removes its temp file and leaves the old file as it was.
 *
 * A `file` that is a symbolic link is written through: the file it points to gets the new text and
 * the link stays a link. Renaming over the link instead would turn a file kept in a dotfiles
 * repository into a plain copy here, and the repository would stop seeing its changes.
 */
export function writeFileAtomic(given: string, text: string, options: WriteOptions = {}): void {
  const mode = options.mode ?? 0o600;
  const shared = options.within !== undefined;
  const file = options.within !== undefined ? placeInside(options.within, given) : writeTarget(given);
  const folder = path.dirname(file);
  if (!shared) fs.mkdirSync(folder, { recursive: true });
  const temp = path.join(folder, `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    // In a shared folder the temp file's name could hold a link too: it goes, and "wx" refuses one put back since.
    if (shared) fs.rmSync(temp, { force: true });
    const fd = fs.openSync(temp, shared ? "wx" : "w", mode);
    try {
      fs.writeFileSync(fd, text);
      // The umask, or a temp file left by a crash, would otherwise decide.
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  syncFolder(folder);
  // The stamp is the file's, read through the link too: a watcher of either name knows the write as ours.
  const stamp = fileStampKey(file);
  for (const full of new Set([path.resolve(given), file])) {
    ownDeletes.delete(full);
    if (stamp) rememberBounded(ownWriteStamps, full, stamp);
  }
}

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** `given` as a path under `root`, split into the folders on the way and the name itself; null when it isn't under it. */
function stepsInside(root: string, given: string): { base: string; file: string; folders: string[] } | null {
  const base = path.resolve(root);
  const file = path.resolve(given);
  const relative = path.relative(base, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const folders: string[] = [];
  let cursor = base;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    cursor = path.join(cursor, part);
    folders.push(cursor);
  }
  return { base, file, folders };
}

/**
 * Where a write to `given` lands in a folder shared with another computer (WriteOptions.within):
 * the path itself, with every folder between `root` and it a real folder by the time this returns.
 * Throws when the path isn't under `root`, when `root` is itself a link, or when a folder sits
 * where the file goes.
 */
function placeInside(root: string, given: string): string {
  const steps = stepsInside(root, given);
  if (!steps) throw new Error("Refusing to write outside a shared folder.");
  fs.mkdirSync(steps.base, { recursive: true });
  if (!lstat(steps.base)?.isDirectory()) throw new Error("Refusing to write through a symbolic link.");
  for (const folder of steps.folders) {
    const stat = lstat(folder);
    if (stat?.isDirectory()) continue;
    // Removing a link removes the link, not what it points to.
    if (stat) fs.rmSync(folder, { force: true });
    fs.mkdirSync(folder, { mode: 0o700 });
  }
  if (lstat(steps.file)?.isDirectory()) throw new Error("Refusing to write over a folder.");
  return steps.file;
}

/**
 * Removes a file VibeForge keeps in a folder shared with another computer. Only the name itself,
 * reached through real folders: a link on the way means the file isn't there, and nothing behind
 * the link is touched.
 */
export function removeInside(given: string, root: string): void {
  const steps = stepsInside(root, given);
  if (!steps || !lstat(steps.base)?.isDirectory()) return;
  for (const folder of steps.folders) if (!lstat(folder)?.isDirectory()) return;
  const stat = lstat(steps.file);
  if (stat && !stat.isDirectory()) fs.rmSync(steps.file, { force: true });
}

/**
 * The text of a regular file no larger than `maxBytes`; null for anything else. For files another
 * computer can put in a shared folder: a symbolic link there is not followed (it could point at any
 * file of this machine's, or at a device that never ends), and a pipe is not waited on.
 */
export function readPlainFile(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    return fs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** A rename is on disk once its folder is. A folder that can't be opened for this (some file systems) is left to the system. */
function syncFolder(folder: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(folder, "r");
    fs.fsyncSync(fd);
  } catch {
    /* best effort: the file itself is on disk */
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Write a JSON file. One that is there and doesn't parse (a hand edit half done) is moved aside to
 * `<name>.broken` first, so saving from the app never loses what its author wrote.
 */
export function writeJson(file: string, value: unknown, options: WriteOptions = {}): void {
  setAsideBroken(file, options);
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options);
}

function setAsideBroken(file: string, options: WriteOptions): void {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  if (!text.trim()) return;
  try {
    JSON.parse(text);
  } catch {
    moveAside(file, options.mode);
  }
}

/**
 * Move `file` to `<name>.broken` (or `<name>.broken-<time>` when one is already there, so an
 * earlier one is kept), owner-only unless `mode` says otherwise. Returns where it went. A `file`
 * that is a symbolic link stays a link: what it points to is copied aside, and the next write goes
 * through the link as usual.
 */
export function moveAside(file: string, mode = 0o600): string {
  const aside = fs.existsSync(`${file}.broken`) ? `${file}.broken-${Date.now()}` : `${file}.broken`;
  let linked = false;
  try {
    linked = fs.lstatSync(file).isSymbolicLink();
  } catch {
    /* moved below, or it fails there as before */
  }
  if (linked) {
    fs.copyFileSync(writeTarget(file), aside);
  } else {
    noteOwnDelete(file);
    fs.renameSync(file, aside);
  }
  fs.chmodSync(aside, mode);
  return aside;
}

export function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
