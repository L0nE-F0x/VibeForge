// Pure, fail-closed risk classification for Viby's headless `command` step.
// Node-free so main process, confirmation cards, and tests share one exact policy.

import { isSafeShellCommand } from "./orchestrator-intel.js";
import { DEFAULT_PROTECTED_PATHS, textReferencesProtectedPath } from "./security.js";

export type CommandRiskLevel = "read" | "low" | "high";

export interface CommandRiskAssessment {
  risk: CommandRiskLevel;
  reason: string;
  blocked?: "protected-path" | "offline";
}

const NETWORK_BINS = new Set([
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ping",
  "ping6",
  "traceroute",
  "dig",
  "nslookup",
  "host",
  "whois",
  "gh",
  "ftp",
  "telnet",
]);

const PRIVILEGED_OR_DESTRUCTIVE = new Set([
  "sudo",
  "doas",
  "su",
  "pkexec",
  "rm",
  "rmdir",
  "shred",
  "unlink",
  "mv",
  "cp",
  "chmod",
  "chown",
  "chgrp",
  "dd",
  "mkfs",
  "fdisk",
  "parted",
  "mount",
  "umount",
  "kill",
  "pkill",
  "killall",
  "reboot",
  "shutdown",
  "poweroff",
  "halt",
  "tee",
  "truncate",
  "env",
  "printenv",
  "eval",
  "exec",
  "source",
  "xargs",
  "yay",
  "paru",
  "apt",
  "apt-get",
  "dnf",
  "zypper",
  "brew",
]);

const READ_SIMPLE_BINS = new Set([
  "ps",
  "pgrep",
  "pidof",
  "lsof",
  "ss",
  "lsblk",
  "df",
  "du",
  "free",
  "uptime",
  "uname",
  "nproc",
  "lscpu",
  "lspci",
  "lsusb",
  "sensors",
  "nvidia-smi",
  "whoami",
  "id",
  "pwd",
  "date",
  "which",
  "type",
  "readlink",
  "realpath",
  "stat",
  "file",
  "ls",
  "tree",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "head",
  "tail",
  "wc",
  "cat",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "basename",
  "dirname",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "hostname",
]);

const UNSAFE_FIND_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const HYPR_READ_SUBS = new Set([
  "clients",
  "activewindow",
  "activeworkspace",
  "workspaces",
  "monitors",
  "devices",
  "cursorpos",
  "version",
  "status",
  "binds",
  "layers",
  "layouts",
  "descriptions",
  "systeminfo",
  "rollinglog",
  "instances",
]);
const HYPR_LOW_DISPATCH = new Set(["workspace", "focuswindow", "movetoworkspace", "movetoworkspacesilent", "fullscreen", "togglesplit"]);
const GIT_READ_SUBS = new Set(["status", "log", "diff", "show", "rev-parse", "branch", "tag", "ls-files", "describe"]);
const GIT_NET_SUBS = new Set(["push", "pull", "fetch", "clone", "ls-remote"]);

function splitSimpleWords(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return [];
  if (cur) out.push(cur);
  return out;
}

function segmentIsNetwork(words: readonly string[]): boolean {
  if (!words.length) return false;
  const bin = words[0];
  if (NETWORK_BINS.has(bin)) return true;
  if (bin === "git" && GIT_NET_SUBS.has(words[1] ?? "")) return true;
  if (bin === "pacman" && words.slice(1).some((w) => /^-[A-Za-z]*S(?:y|u|$)/.test(w) && !/^-[A-Za-z]*S[sSgq]/.test(w))) return true;
  if ((bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") && /^(?:install|add|i|update|up|publish|login)$/.test(words[1] ?? "")) return true;
  if ((bin === "pip" || bin === "pip3") && /^(?:install|download)$/.test(words[1] ?? "")) return true;
  return false;
}

function classifySegment(segment: string): CommandRiskLevel {
  const words = splitSimpleWords(segment);
  if (!words.length) return "high";
  const [bin, ...rest] = words;
  if (PRIVILEGED_OR_DESTRUCTIVE.has(bin)) return "high";
  if (segmentIsNetwork(words)) return "high";
  // Inline shell/script evaluators can execute arbitrary code.
  if (/^(?:bash|sh|zsh|fish|dash)$/.test(bin) || (/^(?:python[\d.]*|node|bun|deno|perl|ruby)$/.test(bin) && rest.some((w) => /^-(?:c|e|p|-eval)$/.test(w)))) {
    return "high";
  }
  if (bin === "hyprctl") {
    const args = rest.filter((a) => !/^-[a-zA-Z]+$/.test(a));
    if (args.length && HYPR_READ_SUBS.has(args[0])) return "read";
    if (args[0] === "dispatch" && args[1]) {
      const target = args[1];
      if (HYPR_LOW_DISPATCH.has(target) || /^hl\.dsp\.focus\(/.test(target)) return "low";
      return "high";
    }
    return "high";
  }
  if (bin === "playerctl") {
    const args = rest.filter((a) => !a.startsWith("-"));
    const sub = args[0] ?? "";
    if (rest.includes("-l") || rest.includes("--list-all") || sub === "status" || sub === "metadata") return "read";
    if (["play", "pause", "play-pause", "stop", "next", "previous", "volume", "position"].includes(sub)) return "low";
    return "high";
  }
  if (bin === "wpctl") {
    const sub = rest[0] ?? "";
    if (sub === "status" || sub === "get-volume" || sub === "inspect") return "read";
    if (sub === "set-volume" || sub === "set-mute") return "low";
    return "high";
  }
  if (bin === "pactl") {
    const sub = rest[0] ?? "";
    if (sub === "list" || sub === "info" || sub.startsWith("get-")) return "read";
    if (sub === "set-sink-volume" || sub === "set-sink-mute" || sub === "set-source-mute") return "low";
    return "high";
  }
  if (bin === "bluetoothctl") {
    const sub = rest[0] ?? "";
    return ["show", "devices", "info", "list"].includes(sub) ? "read" : "high";
  }
  if (bin === "nmcli") {
    const args = rest.filter((a) => !a.startsWith("-"));
    const pair = args.slice(0, 2).join(" ");
    if (["general status", "device status", "device show", "connection show", "radio all", "networking"].includes(pair) || args[0] === "monitor") return "read";
    return "high";
  }
  if (bin === "brightnessctl") {
    const sub = rest.filter((a) => !a.startsWith("-"))[0] ?? "";
    if (!sub || ["get", "max", "info", "g", "m", "i"].includes(sub)) return "read";
    if (sub === "set" || sub === "s") return "low";
    return "high";
  }
  if (bin === "systemctl") {
    const sub = rest.filter((a) => !a.startsWith("-"))[0] ?? "";
    return ["status", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "show", "cat"].includes(sub) ? "read" : "high";
  }
  if (bin === "journalctl") return "read";
  if (bin === "pacman") {
    return rest.some((a) => /^-[Q]/.test(a) || a === "-Ss" || a === "-Si" || a === "-Sg") && !rest.some((a) => /^-[RUD]/.test(a) || /^--(?:remove|upgrade|sync)$/.test(a))
      ? "read"
      : "high";
  }
  if (bin === "git") {
    const sub = rest.find((a) => !a.startsWith("-")) ?? "";
    if (rest.includes("--version") || (GIT_READ_SUBS.has(sub) && !rest.some((a) => a === "-D" || a === "-d" || a === "--delete" || a === "--force"))) {
      return "read";
    }
    return isSafeShellCommand(segment) ? "low" : "high";
  }
  if (bin === "find") {
    return rest.some((a) => UNSAFE_FIND_FLAGS.has(a)) ? "high" : "read";
  }
  if (bin === "sed") {
    if (rest.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place")) return "high";
    if (rest.includes("-n") && !rest.some((a) => /[we]/.test(a))) return "read";
    return "high";
  }
  if (READ_SIMPLE_BINS.has(bin)) {
    return "read";
  }
  if (isSafeLocalRunner(bin, rest)) return "low";
  if (isSafeShellCommand(segment)) return "low";
  return "high";
}

function isSafeRelativeArg(token: string): boolean {
  if (!token || token.startsWith("/") || token.startsWith("~") || token.startsWith("-")) return false;
  return !token.split("/").includes("..");
}

function isSafeLocalRunner(bin: string, rest: readonly string[]): boolean {
  let args = rest;
  if (bin === "npx" || bin === "bunx") {
    if (args[0] === "--no-install") args = args.slice(1);
  } else if ((bin === "pnpm" || bin === "yarn") && args[0] === "exec") {
    args = args.slice(1);
  } else if (!["vitest", "tsc", "biome", "prettier"].includes(bin)) {
    return false;
  }
  const tool = bin === "vitest" || bin === "tsc" || bin === "biome" || bin === "prettier" ? bin : (args[0] ?? "");
  const tail = tool === bin ? args : args.slice(1);
  if (!tool) return false;
  if (tail.some((a) => /^--(?:config|setupFiles|globalSetup|inspect|require|import|loader)\b|^-c$|^--write$|^--apply$|^-w$/i.test(a))) {
    return false;
  }
  if (tool === "vitest") {
    return (
      tail[0] === "run" &&
      tail.slice(1).every((a) => /^--(?:maxWorkers|reporter|silent|bail|passWithNoTests|no-color|run)(?:=[\w.-]+)?$/.test(a) || isSafeRelativeArg(a))
    );
  }
  if (tool === "tsc") {
    if (!tail.includes("--noEmit")) return false;
    for (let i = 0; i < tail.length; i += 1) {
      const a = tail[i];
      if (a === "--noEmit" || a === "--pretty" || /^--pretty=(?:true|false)$/.test(a)) continue;
      if ((a === "-p" || a === "--project") && /^tsconfig(?:[\w.-]+)?\.json$/.test(tail[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      return false;
    }
    return true;
  }
  if (tool === "biome") {
    return (tail[0] === "check" || tail[0] === "lint") && tail.slice(1).every((a) => /^--(?:max-diagnostics|diagnostic-level|colors|no-errors-on-unmatched)(?:=[\w.-]+)?$/.test(a) || isSafeRelativeArg(a));
  }
  if (tool === "prettier") {
    return (tail.includes("--check") || tail.includes("-c")) && tail.every((a) => a === "--check" || a === "-c" || isSafeRelativeArg(a));
  }
  return false;
}

/** Strip only exact unquoted stderr-discard (`2>/dev/null`) or stream-merge (`2>&1`) tokens. */
function stripHarmlessStderrRedirects(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        out += ch + command[i + 1];
        i += 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "2" && command[i + 1] === ">" && (i === 0 || /[\s|&;]/.test(command[i - 1]))) {
      const rest = command.slice(i);
      const safe = /^2>\s*\/dev\/null(?=$|[\s|&;])|^2>&1(?=$|[\s|&;])/.exec(rest);
      if (safe) {
        i += safe[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

function splitUnquoted(command: string, sep: "&&" | "||" | "|" | ";"): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    // An escaped quote neither opens nor closes one, or what follows would hide inside it.
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      cur += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (sep === ";" && ch === ";") {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    if (sep === "&&" && ch === "&" && command[i + 1] === "&") {
      parts.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (sep === "||" && ch === "|" && command[i + 1] === "|") {
      parts.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (sep === "|" && ch === "|" && command[i + 1] !== "|" && command[i - 1] !== "|") {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

function hasUnsafeShellSyntax(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "\n" || ch === "\r" || ch === "\0") return true;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return true;
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    // `;` is split like `&&`, each part judged by itself; `;;` belongs to `case`.
    if (ch === ";" && command[i + 1] === ";") return true;
    if (ch === ">" || ch === "<" || ch === "`") return true;
    if (ch === "$" && command[i + 1] === "(") return true;
    if (ch === "&" && command[i + 1] !== "&" && command[i - 1] !== "&") return true;
  }
  return quote !== null;
}

/**
 * Classifies a headless machine command into `"read"`, `"low"`, or `"high"` risk.
 * Always fails closed to `"high"` for unknown commands, shell syntax that can mutate or substitute,
 * privilege escalation, package changes, file redirects, or Protected Path references.
 * Allows harmless stderr-discard (`2>/dev/null`, `2>&1`) and `;` or `||` chains when every part is
 * itself classified as safe (e.g. `ls -la ~/.codex/AGENTS.md 2>/dev/null || true`).
 */
export function classifyCommandRisk(
  command: string,
  opts?: { protectedPaths?: readonly string[]; strictOffline?: boolean },
): CommandRiskAssessment {
  const trimmed = (command ?? "").trim();
  if (!trimmed) return { risk: "high", reason: "Empty command." };
  const protectedPaths = opts?.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  if (textReferencesProtectedPath(trimmed, protectedPaths)) {
    return { risk: "high", blocked: "protected-path", reason: "Command references a Protected Path." };
  }
  // Check Strict Offline even when syntax is complex.
  const roughParts = trimmed.split(/&&|\|\||[|;\n]/).map((s) => splitSimpleWords(s.trim())).filter((w) => w.length);
  if (opts?.strictOffline && roughParts.some((words) => segmentIsNetwork(words))) {
    return { risk: "high", blocked: "offline", reason: "Blocked while Strict Offline Mode is on." };
  }
  const normalized = stripHarmlessStderrRedirects(trimmed);
  if (!normalized || hasUnsafeShellSyntax(normalized)) {
    return { risk: "high", reason: "Command uses redirects, subshells, or chaining that may mutate state." };
  }
  const andParts = splitUnquoted(normalized.replace(/;$/, ""), ";").flatMap((part) => splitUnquoted(part, "&&"));
  let highest: CommandRiskLevel = "read";
  for (const andPart of andParts) {
    if (!andPart) return { risk: "high", reason: "Empty command segment." };
    for (const orPart of splitUnquoted(andPart, "||")) {
      if (!orPart) return { risk: "high", reason: "Empty command segment." };
      for (const seg of splitUnquoted(orPart, "|")) {
        if (!seg) return { risk: "high", reason: "Empty pipeline segment." };
        const level = classifySegment(seg);
        if (level === "high") {
          return { risk: "high", reason: `Command "${splitSimpleWords(seg)[0] ?? seg}" may modify the system or expose sensitive data.` };
        }
        if (level === "low") highest = "low";
      }
    }
  }
  return highest === "read"
    ? { risk: "read", reason: "Read-only local inspection command." }
    : { risk: "low", reason: "Safe local desktop control or check command." };
}

/**
 * Turns common local inspection commands into concise human-readable labels for Viby chips and
 * status lines (full command text stays available inside the chip's details popover).
 */
export function humanizeCommandLabel(command: string): string {
  const clean = stripHarmlessStderrRedirects((command ?? "").trim())
    .replace(/\s*\|\|\s*(?:true|echo\s+[^|&;]+|printf\s+[^|&;]+)$/i, "")
    .trim();
  if (!clean) return "command";
  const firstPipe = splitUnquoted(splitUnquoted(splitUnquoted(clean, ";")[0] ?? clean, "&&")[0] ?? clean, "||")[0] ?? clean;
  const pipeSegs = splitUnquoted(firstPipe, "|");
  const words = splitSimpleWords(pipeSegs[0] ?? "");
  const [bin, ...rest] = words;
  const positional = rest.filter((w) => !w.startsWith("-"));
  if (bin === "ls" || bin === "stat" || bin === "file") {
    if (!positional.length) return "List folder";
    const first = positional[0];
    return positional.length > 1 ? `Check ${first} (+${positional.length - 1})` : `Check ${first}`;
  }
  if (bin === "test") {
    const target = positional[0];
    return target ? `Check ${target}` : "Check file";
  }
  if (bin === "pwd") return "Check current folder";
  if (bin === "which" && positional[0]) return `Check ${positional[0]} path`;
  if (bin === "git") {
    const sub = positional[0] ?? "";
    if (sub === "status") return "Git status";
    if (sub === "log") return "Git log";
    if (sub === "diff") return "Git diff";
    if (sub === "branch") return "Git branches";
  }
  if (bin === "hyprctl") {
    const sub = positional[0] ?? "";
    if (sub === "clients") return "List windows";
    if (sub === "activewindow") return "Check active window";
    if (sub === "workspaces" || sub === "activeworkspace") return "Check workspaces";
  }
  if (bin === "ps" || bin === "pgrep") {
    const grepSeg = pipeSegs.find((s) => /^grep\b/.test(s));
    const grepTarget = grepSeg ? splitSimpleWords(grepSeg).slice(1).find((w) => !w.startsWith("-")) : positional[0];
    return grepTarget ? `Check processes (${grepTarget})` : "Check running processes";
  }
  if (bin === "wpctl" || bin === "pactl") return "Check audio status";
  if (bin === "playerctl") return "Check media playback";
  const compact = clean.replace(/\s+/g, " ");
  return compact.length > 52 ? `${compact.slice(0, 51).trimEnd()}…` : compact;
}
