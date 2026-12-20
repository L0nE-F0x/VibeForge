import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Put new bytes at a path in someone's working tree the way checkout would, and never half of them:
 * Apply and "Put files back" use this. The bytes go into a temporary file beside the target, reach
 * the disk, and only then take its name, so a full disk, a size limit or a crash leaves the old
 * file as it was instead of a truncated one. A symlink for git mode 120000, the executable bit for
 * 100755. A file that was there keeps its permission bits (the executable bit set or cleared as git
 * says); a new one gets them less the umask. Renaming over the target also leaves any other hard
 * link to the old file holding the old bytes, as checkout does.
 *
 * `before` is what stood at `target` when the caller looked (null for nothing). The target is put
 * in place only while that is still so: "changed" when it isn't, "failed" when the file couldn't
 * be written. Either way the target is untouched and no temporary file is left.
 */
export function replaceFile(target: string, gitMode: string, data: Buffer, before: fs.Stats | null): "written" | "changed" | "failed" {
  if (before?.isDirectory()) return "failed";
  const folder = path.dirname(target);
  let temp = "";
  try {
    fs.mkdirSync(folder, { recursive: true });
    temp = path.join(folder, `.${path.basename(target).slice(0, 80)}.vibeforge-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    if (gitMode === "120000") {
      fs.symlinkSync(data, temp);
    } else {
      const executable = gitMode === "100755";
      // A new file gets these less the umask, as checkout gives it.
      const fd = fs.openSync(temp, "wx", executable ? 0o777 : 0o666);
      try {
        fs.writeFileSync(fd, data);
        if (before?.isFile()) {
          const bits = before.mode & 0o777;
          fs.fchmodSync(fd, executable ? bits | ((bits & 0o444) >> 2) : bits & ~0o111);
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    // Looked at once more right before it takes the name: an editor saving meanwhile wins.
    if (!sameEntry(before, lstatOrNull(target))) {
      fs.rmSync(temp, { force: true });
      return "changed";
    }
    fs.renameSync(temp, target);
  } catch {
    if (temp) fs.rmSync(temp, { force: true });
    return "failed";
  }
  syncFolder(folder);
  return "written";
}

/** Whether two looks at one path found the same thing there: nothing both times, or the same file not written to since. */
export function sameEntry(a: fs.Stats | null, b: fs.Stats | null): boolean {
  if (!a || !b) return !a && !b;
  return a.ino === b.ino && a.dev === b.dev && a.mode === b.mode && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** A rename is on disk once its folder is. A folder that can't be opened for this is left to the system. */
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
