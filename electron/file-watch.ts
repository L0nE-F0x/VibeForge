import fs from "node:fs";
import path from "node:path";

export interface FilesChangedEvent {
  root: string;
  /** Changed paths inside `root` (relative POSIX paths, or `""` when unknown). */
  paths: string[];
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-electron",
  "build",
  ".next",
  ".nuxt",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".turbo",
  ".vite",
  "coverage",
]);

const BATCH_MS = 250;
const MAX_BATCH_PATHS = 64;

function shouldIgnoreRel(rel: string): boolean {
  if (!rel) return false;
  const parts = rel.replace(/\\/g, "/").split("/");
  return parts.some((segment) => SKIP_DIRS.has(segment));
}

/**
 * Skipped folders are left out of the watch itself, not only out of the reports: Node keeps a list of
 * everything it watches and searches all of it for each deletion, on the main thread, so a build
 * clearing a large cache under `target` froze the app for minutes. Node versions without `ignore`
 * disregard it (the handler still filters); Electron's has it, and @types/node 22 does not list it yet.
 */
const WATCH_OPTIONS: fs.WatchOptions & { ignore: (rel: string) => boolean } = { recursive: true, ignore: shouldIgnoreRel };

/**
 * Lightweight single-root workspace file watcher for FilesPanel live refresh and Viewer hot-reload.
 * Uses Node's built-in `fs.watch` (recursive when supported, with automatic non-recursive fallback),
 * ignores build/VCS noise, batches bursts, and tears down cleanly on App Lock or quit.
 */
export class FileWatcher {
  private watcher: fs.FSWatcher | null = null;
  private watchedRoot: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pending = new Set<string>();

  constructor(private readonly onChange: (event: FilesChangedEvent) => void) {}

  watch(dir: string | null): void {
    const clean = typeof dir === "string" && dir.trim() && path.isAbsolute(dir.trim()) ? path.resolve(dir.trim()) : null;
    if (clean === this.watchedRoot) return;
    this.clear();
    if (!clean) return;
    try {
      if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) return;
    } catch {
      return;
    }
    this.watchedRoot = clean;
    let watch: fs.FSWatcher;
    const handle = (_event: string, filename: string | Buffer | null) => {
      if (this.watcher !== watch) return;
      const rel = typeof filename === "string" ? filename : filename ? filename.toString("utf8") : "";
      const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
      if (shouldIgnoreRel(norm)) return;
      // An unknown path means refresh everything. Losing the 65th file silently leaves a
      // Live preview stale. Start the clock once so a continuous build still delivers edits.
      if (!this.pending.has("")) {
        this.pending.add(norm);
        if (!norm || this.pending.size > MAX_BATCH_PATHS) {
          this.pending.clear();
          this.pending.add("");
        }
      }
      if (this.timer) return;
      this.timer = setTimeout(() => this.flush(), BATCH_MS);
      this.timer.unref?.();
    };
    try {
      watch = fs.watch(clean, WATCH_OPTIONS, handle);
    } catch {
      // Fall back to non-recursive root watching if recursive watch hits OS limits (ENOSPC/EMFILE).
      try {
        watch = fs.watch(clean, handle);
      } catch {
        this.watchedRoot = null;
        return;
      }
    }
    this.watcher = watch;
    watch.on("error", () => {
      if (this.watcher === watch) this.clear();
    });
  }

  private flush(): void {
    this.timer = null;
    const root = this.watchedRoot;
    if (!root || !this.pending.size) return;
    const paths = [...this.pending];
    this.pending.clear();
    this.onChange({ root, paths });
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* already closed */
      }
      this.watcher = null;
    }
    this.watchedRoot = null;
  }
}
