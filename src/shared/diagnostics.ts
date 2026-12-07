// What Copy diagnostics leaves out of the text a person pastes into a public bug report: who they
// are (their home folder's name) and what they work on (the names of files in synced workspaces).

/** `text` with the home folder written as `~`, wherever a path starts with it. */
export function shortenHome(text: string, home: string | null | undefined): string {
  const known = home && home !== "/" ? home.replace(/\/+$/, "") : "";
  const named = known ? text.split(known).join("~") : text;
  // Without the folder to go by (the window knows it only once the app has said), and for any other account's: the usual places.
  return named.replace(/(?:\/var)?\/home\/[^/\s"'`:,;)]+|\/Users\/[^/\s"'`:,;)]+/g, "~");
}

/** A line Syncthing wrote about one file or folder: what it could not sync, by its path. */
const ABOUT_A_FILE = /Syncthing: \S+ .*\b(?:path|file|item)="?[^\s"]/;

/**
 * The end of VibeForge's log as a bug report carries it: home written as `~`, and Syncthing's
 * lines about single files (each names a file in a synced workspace) left out, with one line in
 * their place saying how many.
 */
export function diagnosticLog(lines: readonly string[], home: string | null | undefined): string[] {
  const kept: string[] = [];
  let left = 0;
  let at = -1;
  for (const line of lines) {
    if (ABOUT_A_FILE.test(line)) {
      if (at < 0) at = kept.length;
      left += 1;
      continue;
    }
    kept.push(shortenHome(line, home));
  }
  if (left) kept.splice(at, 0, `(${left} line${left === 1 ? "" : "s"} from Syncthing about single files left out)`);
  return kept;
}
