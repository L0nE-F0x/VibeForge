import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SECURITY_ERRORS, type AuthResult, type SystemAuthAvailability, type SystemAuthBackend } from "../src/shared/security.js";

const PROBE_TIMEOUT_MS = 3_000;
const AUTH_TIMEOUT_MS = 60_000;
const PROBE_CACHE_MS = 30_000;

/**
 * Where the system's own tools live, in the order tried. Root owns these, so what answers for
 * `pkexec` or `gdbus` there is the system's; `PATH` can put anyone's program first. The two
 * `/run` folders are NixOS's. `/usr/local/bin` comes last.
 */
export const SYSTEM_BIN_DIRS: readonly string[] = ["/usr/bin", "/bin", "/run/wrappers/bin", "/run/current-system/sw/bin", "/usr/local/bin"];

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A system tool by name, from the fixed system folders only, never from `PATH`. */
export function systemBin(name: string, isExecutable: (file: string) => boolean = isExecutableFile): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  for (const dir of SYSTEM_BIN_DIRS) {
    const file = path.join(dir, name);
    if (isExecutable(file)) return file;
  }
  return null;
}

export type ExecFileResult = { stdout: string; stderr: string; code: number };
export type SystemExecFile = (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecFileResult>;
export type SystemSpawn = (file: string, args: readonly string[], opts: { signal?: AbortSignal; timeoutMs: number }) => Promise<ExecFileResult & { aborted?: boolean }>;

export interface SystemAuthOptions {
  /** Finds `pkexec`, `true`, `fprintd-verify` and `fprintd-list`: by default in the system folders only. */
  resolveBin?: (bin: string) => string | null;
  execFileImpl?: SystemExecFile;
  spawnImpl?: SystemSpawn;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  username?: string;
  timeoutMs?: number;
  now?: () => number;
}

function defaultExecFile(file: string, args: readonly string[], timeoutMs: number): Promise<ExecFileResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, encoding: "utf8", maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code = error ? (typeof rawCode === "number" ? rawCode : 1) : 0;
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code });
    });
  });
}

function defaultSpawn(file: string, args: readonly string[], opts: { signal?: AbortSignal; timeoutMs: number }): Promise<ExecFileResult & { aborted?: boolean }> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ stdout: "", stderr: "", code: 126, aborted: true });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ stdout: "", stderr: "", code: 127 });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code, aborted });
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const hard = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, 1500);
      hard.unref();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
      finish(126);
    };

    const timer = setTimeout(() => {
      aborted = true;
      killChild();
      finish(126);
    }, opts.timeoutMs);
    timer.unref();

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 32_768) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 32_768) stderr += chunk;
    });
    child.once("error", () => finish(127));
    child.once("close", (code) => finish(typeof code === "number" ? code : 1));
  });
}

/** Parses `fprintd-list <user>` output to check whether any fingers are enrolled. */
export function hasEnrolledFingerprints(stdout: string): boolean {
  if (!stdout.trim()) return false;
  if (/has no fingers enrolled/i.test(stdout)) return false;
  return /^\s*-\s+\S+/m.test(stdout);
}

/**
 * Optional Linux system password & fingerprint authentication via polkit (`pkexec`) and `fprintd`.
 * - Non-blocking child execution with timeout + cancellation support.
 * - Clean graceful fallback (`available: false, backend: "none"`) when unavailable or headless.
 */
export class SystemAuth {
  private readonly resolveBin: (bin: string) => string | null;
  private readonly execFileImpl: SystemExecFile;
  private readonly spawnImpl: SystemSpawn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly username: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  private cached: { at: number; value: SystemAuthAvailability } | null = null;
  private inflightProbe: Promise<SystemAuthAvailability> | null = null;
  private inflightAuth: Promise<AuthResult> | null = null;
  private activeAbort: AbortController | null = null;

  constructor(opts: SystemAuthOptions = {}) {
    this.resolveBin = opts.resolveBin ?? systemBin;
    this.execFileImpl = opts.execFileImpl ?? defaultExecFile;
    this.spawnImpl = opts.spawnImpl ?? defaultSpawn;
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    this.username = opts.username ?? (() => {
      try {
        return os.userInfo().username;
      } catch {
        return this.env.USER || "";
      }
    })();
    this.timeoutMs = opts.timeoutMs ?? AUTH_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Last probed availability without spawning processes (returns unavailable until probed). */
  snapshot(): SystemAuthAvailability {
    return (
      this.cached?.value ?? {
        available: false,
        fingerprint: false,
        backend: "none",
        reason: null,
      }
    );
  }

  /** Probe available Linux authentication backends (`pkexec` + `fprintd`). */
  async probe(force = false): Promise<SystemAuthAvailability> {
    if (!force && this.cached && this.now() - this.cached.at < PROBE_CACHE_MS) {
      return this.cached.value;
    }
    if (!force && this.inflightProbe) return this.inflightProbe;
    const run = this.detect()
      .then((result) => {
        this.cached = { at: this.now(), value: result };
        return result;
      })
      .finally(() => {
        if (this.inflightProbe === run) this.inflightProbe = null;
      });
    this.inflightProbe = run;
    return run;
  }

  private async detect(): Promise<SystemAuthAvailability> {
    if (this.platform !== "linux") {
      return { available: false, fingerprint: false, backend: "none", reason: "Linux only" };
    }
    const pkexec = this.resolveBin("pkexec");
    const trueBin = this.resolveBin("true");
    const fprintdVerify = this.resolveBin("fprintd-verify");
    const fprintdList = this.resolveBin("fprintd-list");

    let fingerprint = false;
    if (fprintdVerify && fprintdList && this.username) {
      const listed = await this.execFileImpl(fprintdList, [this.username], PROBE_TIMEOUT_MS).catch(() => ({ stdout: "", stderr: "", code: 1 }));
      fingerprint = listed.code === 0 && hasEnrolledFingerprints(listed.stdout);
    }

    const hasGraphicalSession = Boolean(this.env.DISPLAY || this.env.WAYLAND_DISPLAY);
    const canPolkit = Boolean(pkexec && trueBin && hasGraphicalSession);

    let backend: SystemAuthBackend = "none";
    if (canPolkit) backend = "polkit";
    else if (fingerprint && fprintdVerify) backend = "fprintd";

    if (backend === "none") {
      const reason = !hasGraphicalSession && pkexec ? "No graphical authentication agent session." : "No polkit or fingerprint backend found.";
      return { available: false, fingerprint, backend: "none", reason };
    }
    return { available: true, fingerprint, backend, reason: null };
  }

  /** Cancel any in-flight authentication prompt (e.g. on shutdown or window close). */
  cancel(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  /**
   * Prompt OS password or fingerprint verification via the detected Linux backend.
   * Serializes concurrent calls so overlapping prompts never stack.
   */
  async authenticate(opts: { signal?: AbortSignal } = {}): Promise<AuthResult> {
    if (this.inflightAuth) return this.inflightAuth;
    const run = this.runAuth(opts.signal).finally(() => {
      if (this.inflightAuth === run) this.inflightAuth = null;
    });
    this.inflightAuth = run;
    return run;
  }

  private async runAuth(externalSignal?: AbortSignal): Promise<AuthResult> {
    if (externalSignal?.aborted) {
      return { ok: false, reason: "system-cancelled" };
    }
    const info = await this.probe();
    if (externalSignal?.aborted) {
      return { ok: false, reason: "system-cancelled" };
    }
    if (!info.available || info.backend === "none") {
      return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      if (info.backend === "polkit") {
        const pkexec = this.resolveBin("pkexec");
        const trueBin = this.resolveBin("true");
        if (!pkexec || !trueBin) {
          return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
        }
        const res = await this.spawnImpl(pkexec, [trueBin], { signal: controller.signal, timeoutMs: this.timeoutMs });
        if (res.code === 0 && !res.aborted) return { ok: true };
        if (res.aborted || res.code === 126) return { ok: false, reason: "system-cancelled" };
        return { ok: false, reason: "system-failed" };
      }

      if (info.backend === "fprintd") {
        const verifyBin = this.resolveBin("fprintd-verify");
        if (!verifyBin) {
          return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
        }
        const res = await this.spawnImpl(verifyBin, [], { signal: controller.signal, timeoutMs: this.timeoutMs });
        if (res.code === 0 && !res.aborted && /verify-match/i.test(res.stdout)) return { ok: true };
        if (res.aborted) return { ok: false, reason: "system-cancelled" };
        return { ok: false, reason: "system-failed" };
      }

      return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (this.activeAbort === controller) this.activeAbort = null;
    }
  }
}
