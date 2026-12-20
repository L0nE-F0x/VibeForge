import fs from "node:fs";
import path from "node:path";

// Git reads a repository's settings and hooks from its "common dir": `.git` itself in an ordinary
// repository, or the folder `.git/commondir` names when that file is there. That file is how a
// branch opened beside its repository (`git worktree`) finds the repository; an ordinary main
// repository never has one. In a synced folder `.git` comes from another machine, so a `commondir`
// there could point git at settings and hooks that machine wrote, and git would run them here.
// Sync leaves it out now (protocol.ts), and VibeForge runs none of its own git in a repository
// that has one, in case one arrived before. `objects/info/alternates` (objects read from another
// folder) is refused in synced repositories too: history there must be this repository's own.

/** The message for a repository VibeForge runs no git in: `file` is the file that redirects it. */
export function redirectedText(file: string): string {
  return `${file} points git at another folder, so VibeForge runs no git there. Remove it if you didn't put it there.`;
}

function there(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    // Anything but "not there" (a permissions error, say) counts as there: refused, not trusted.
    return (error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
}

/**
 * The file that makes the repository at `root` take git's settings, hooks or history from another
 * folder, or null when it has none. Only a repository with its own `.git` folder is looked at: a
 * `.git` file is a checkout whose repository is elsewhere, where `commondir` belongs.
 * `alternates` also refuses borrowed objects (for synced repositories).
 */
export function redirectedGitDir(root: string, options: { alternates?: boolean } = {}): string | null {
  const gitDir = path.join(root, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(gitDir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  const commondir = path.join(gitDir, "commondir");
  if (there(commondir)) return commondir;
  const alternates = path.join(gitDir, "objects", "info", "alternates");
  if (options.alternates && there(alternates)) return alternates;
  return null;
}

/**
 * As redirectedGitDir, for the repository git would find from `cwd`: the nearest folder at or
 * above it with a `.git`, followed through links as git follows them. Null outside a repository,
 * and when `cwd` can't be looked at (git will say why itself).
 */
export async function redirectedGitAbove(cwd: string): Promise<string | null> {
  let dir: string;
  try {
    dir = await fs.promises.realpath(cwd);
  } catch {
    return null;
  }
  for (;;) {
    const found = await fs.promises.lstat(path.join(dir, ".git")).then(
      (stat) => stat,
      () => null,
    );
    if (found) return found.isDirectory() ? redirectedGitDir(dir) : null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
