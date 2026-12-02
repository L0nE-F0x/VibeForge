import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog, auditLogPath } from "../../src/core/audit-log.js";
import { REDACTED } from "../../src/core/secret-scrub.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-audit-"));
  tempDirs.push(dir);
  return dir;
}

function modeOf(target: string): number {
  return fs.statSync(target).mode & 0o777;
}

describe("local 0o600 JSONL security audit log", () => {
  it("writes 0o600 JSONL in a 0o700 folder, scrubs secrets, and filters newest-first", () => {
    const dataRoot = tempDir();
    let tick = Date.parse("2026-12-02T10:00:00.000Z");
    const log = new AuditLog(auditLogPath(dataRoot), {
      now: () => {
        tick += 1000;
        return new Date(tick);
      },
    });

    log.append({
      category: "auth",
      action: "unlock",
      outcome: "failed",
      summary: "Failed unlock attempt with sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz1234",
      meta: { token: "ghp_0123456789abcdefghijABCDEFGHIJ", attempts: 1 },
    });
    log.append({
      category: "lockdown",
      action: "activate",
      outcome: "ok",
      summary: "Emergency lockdown engaged",
      meta: { stoppedAgents: 2, lockApp: true },
    });
    log.append({
      category: "phone",
      action: "send",
      outcome: "denied",
      summary: "Blocked phone /api/send in read-only mode",
    });

    expect(modeOf(path.dirname(log.file))).toBe(0o700);
    expect(modeOf(log.file)).toBe(0o600);
    expect(log.count()).toBe(3);

    const all = log.list();
    expect(all.map((e) => e.action)).toEqual(["send", "activate", "unlock"]);
    expect(all[2].summary).toContain(REDACTED);
    expect(all[2].summary).not.toContain("sk-proj-");
    expect(all[2].meta?.token).toBe(REDACTED);
    expect(all[2].meta?.attempts).toBe(1);

    // Filter by category, outcome, search, and limit
    expect(log.list({ category: "lockdown" }).map((e) => e.action)).toEqual(["activate"]);
    expect(log.list({ outcome: "denied" }).map((e) => e.action)).toEqual(["send"]);
    expect(log.list({ search: "read-only" }).map((e) => e.action)).toEqual(["send"]);
    expect(log.list({ limit: 2 })).toHaveLength(2);

    // Export filtered JSONL and clear
    const exported = log.exportJsonl({ category: "lockdown" });
    const parsed = exported.trim().split("\n").map((line) => JSON.parse(line));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].action).toBe("activate");

    log.clear();
    expect(log.count()).toBe(0);
    expect(log.list()).toEqual([]);
  });

  it("rotates cleanly when exceeding maxLines or maxBytes, preserves 0o600, and ignores corrupted lines", () => {
    const file = path.join(tempDir(), "logs", "security-audit.jsonl");
    const log = new AuditLog(file, { maxLines: 12, keepLines: 6, maxBytes: 100_000 });

    for (let i = 1; i <= 15; i += 1) {
      log.append({ category: "viby", action: `step-${i}`, outcome: "ok", summary: `Step ${i}` });
    }

    // After hitting 13 lines (> 12), rotated down to 6, then 2 more appended -> 8 lines
    expect(log.count()).toBe(8);
    expect(log.list()[0].action).toBe("step-15");
    expect(log.list().at(-1)?.action).toBe("step-8");
    expect(modeOf(file)).toBe(0o600);

    // Inject a corrupted line and ensure list/count stay resilient
    fs.appendFileSync(file, "{not valid json\n");
    expect(log.count()).toBe(8);

    // Byte-cap rotation
    const byteFile = path.join(tempDir(), "logs", "bytes.jsonl");
    const byteLog = new AuditLog(byteFile, { maxBytes: 4_096, maxLines: 5_000, keepLines: 10 });
    for (let i = 1; i <= 40; i += 1) {
      byteLog.append({ category: "policy", action: `big-${i}`, outcome: "info", summary: `${"x".repeat(200)}-${i}` });
    }
    expect(fs.statSync(byteFile).size).toBeLessThanOrEqual(4_096);
    expect(byteLog.list()[0].action).toBe("big-40");
    expect(modeOf(byteFile)).toBe(0o600);
  });
});
