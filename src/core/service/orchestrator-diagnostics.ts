export type VibyTurnOutcome =
  | "answered"
  | "planned"
  | "executed"
  | "aborted"
  | "timeout"
  | "failed"
  | "noEngine"
  | "signIn"
  | "unreadable";

export interface VibyTurnMetric {
  at: string;
  source: "think" | "quickAct" | "run";
  engineId?: string;
  model?: string;
  warmSession?: boolean;
  repaired?: boolean;
  prematureStopRetried?: boolean;
  continuationDepth?: number;
  postconditionDiscrepancies?: number;
  totalMs: number;
  contextMs?: number;
  plannerMs?: number;
  plannerCalls?: number;
  executionMs?: number;
  outcome: VibyTurnOutcome;
  stepKinds: string[];
  failedSteps: number;
  errorKind?: string;
}

/** Privacy-safe numeric/status metrics for voice pipeline diagnostics (never contains transcripts or audio). */
export interface VibyVoiceMetrics {
  sttMs: number | null;
  sttVia: string | null;
  ttsFirstAudioMs: number | null;
  vadActive: boolean;
  echoCancelActive: boolean;
}

export interface VibyDiagnosticsSummary {
  totalTurns: number;
  errorCount: number;
  warmHits: number;
  repairs: number;
  continuationCount: number;
  prematureStopRetries: number;
  postconditionDiscrepancies: number;
  avgTotalMs: number;
  avgPlannerMs: number;
  p95TotalMs: number;
  recent: VibyTurnMetric[];
  voice?: VibyVoiceMetrics | null;
}

const ERROR_OUTCOMES = new Set<VibyTurnOutcome>(["timeout", "failed", "noEngine", "signIn", "unreadable"]);

/**
 * Bounded, privacy-safe telemetry buffer for Viby turns and plan runs.
 * Records latency breakdowns, warm-session hits, repairs, and failure categories —
 * never prompts, transcripts, file paths, or terminal output.
 */
export class VibyDiagnostics {
  private entries: VibyTurnMetric[] = [];
  private voiceMetrics: VibyVoiceMetrics | null = null;

  constructor(private readonly cap = 40) {}

  record(metric: VibyTurnMetric): void {
    this.entries.push(metric);
    if (this.entries.length > this.cap) this.entries.splice(0, this.entries.length - this.cap);
  }

  /** Store latest privacy-safe numeric-only voice metrics snapshot (never transcripts or audio). */
  setVoiceMetrics(metrics: VibyVoiceMetrics | null): void {
    if (!metrics) {
      this.voiceMetrics = null;
      return;
    }
    this.voiceMetrics = {
      sttMs: typeof metrics.sttMs === "number" && Number.isFinite(metrics.sttMs) ? Math.max(0, Math.round(metrics.sttMs)) : null,
      sttVia: typeof metrics.sttVia === "string" && metrics.sttVia.trim() ? metrics.sttVia.trim().slice(0, 32) : null,
      ttsFirstAudioMs:
        typeof metrics.ttsFirstAudioMs === "number" && Number.isFinite(metrics.ttsFirstAudioMs)
          ? Math.max(0, Math.round(metrics.ttsFirstAudioMs))
          : null,
      vadActive: Boolean(metrics.vadActive),
      echoCancelActive: Boolean(metrics.echoCancelActive),
    };
  }

  getVoiceMetrics(): VibyVoiceMetrics | null {
    return this.voiceMetrics ? { ...this.voiceMetrics } : null;
  }

  recent(limit = this.cap): VibyTurnMetric[] {
    return this.entries.slice(-Math.max(1, limit));
  }

  summary(): VibyDiagnosticsSummary {
    const totalTurns = this.entries.length;
    const voice = this.getVoiceMetrics();
    if (!totalTurns) {
      return {
        totalTurns: 0,
        errorCount: 0,
        warmHits: 0,
        repairs: 0,
        continuationCount: 0,
        prematureStopRetries: 0,
        postconditionDiscrepancies: 0,
        avgTotalMs: 0,
        avgPlannerMs: 0,
        p95TotalMs: 0,
        recent: [],
        ...(voice ? { voice } : {}),
      };
    }
    let errorCount = 0;
    let warmHits = 0;
    let repairs = 0;
    let continuationCount = 0;
    let prematureStopRetries = 0;
    let postconditionDiscrepancies = 0;
    let sumTotal = 0;
    let sumPlanner = 0;
    let plannerSamples = 0;
    const totals: number[] = [];
    for (const entry of this.entries) {
      if (ERROR_OUTCOMES.has(entry.outcome) || entry.failedSteps > 0) errorCount += 1;
      if (entry.warmSession) warmHits += 1;
      if (entry.repaired) repairs += 1;
      if (entry.prematureStopRetried) prematureStopRetries += 1;
      if (typeof entry.continuationDepth === "number" && entry.continuationDepth > 0) continuationCount += 1;
      if (typeof entry.postconditionDiscrepancies === "number" && entry.postconditionDiscrepancies > 0) {
        postconditionDiscrepancies += entry.postconditionDiscrepancies;
      }
      sumTotal += entry.totalMs;
      totals.push(entry.totalMs);
      if (typeof entry.plannerMs === "number") {
        sumPlanner += entry.plannerMs;
        plannerSamples += 1;
      }
    }
    totals.sort((a, b) => a - b);
    const p95Idx = Math.min(totals.length - 1, Math.floor((totals.length - 1) * 0.95));
    return {
      totalTurns,
      errorCount,
      warmHits,
      repairs,
      continuationCount,
      prematureStopRetries,
      postconditionDiscrepancies,
      avgTotalMs: Math.round(sumTotal / totalTurns),
      avgPlannerMs: plannerSamples ? Math.round(sumPlanner / plannerSamples) : 0,
      p95TotalMs: Math.round(totals[p95Idx] ?? 0),
      recent: this.recent(8),
      ...(voice ? { voice } : {}),
    };
  }

  format(extra?: { warmActive?: boolean; cachedContext?: boolean; activeWaits?: number; voice?: VibyVoiceMetrics | null }): string {
    return this.formatSummary(extra);
  }

  formatSummary(extra?: { warmActive?: boolean; cachedContext?: boolean; activeWaits?: number; voice?: VibyVoiceMetrics | null }): string {
    const stats = this.summary();
    const voice = extra?.voice !== undefined ? extra.voice : this.voiceMetrics;
    const voiceBits = voice
      ? [
          voice.sttMs !== null ? `STT ${Math.round(voice.sttMs)}ms${voice.sttVia ? ` (${voice.sttVia})` : ""}` : voice.sttVia ? `STT ${voice.sttVia}` : "",
          voice.ttsFirstAudioMs !== null ? `TTS first audio ${Math.round(voice.ttsFirstAudioMs)}ms` : "",
          `VAD ${voice.vadActive ? "on" : "off"}`,
          `AEC ${voice.echoCancelActive ? "on" : "off"}`,
        ].filter(Boolean)
      : [];
    const voiceLine = voiceBits.length ? `Voice: ${voiceBits.join(" · ")}` : "";
    const stateBits = [
      extra?.warmActive ? "warm planner ready" : "warm planner idle",
      extra?.cachedContext ? "context cached" : "context cold",
      ...(extra?.activeWaits ? [`${extra.activeWaits} chained wait(s)`] : []),
    ];
    if (!stats.totalTurns) {
      const base = `Viby diagnostics: no recorded turns yet (${stateBits.join(" · ")}).`;
      return voiceLine ? `${base}\n${voiceLine}` : base;
    }
    const header = `Viby diagnostics (${stats.totalTurns} turn${stats.totalTurns === 1 ? "" : "s"} · ${stats.errorCount} issue${stats.errorCount === 1 ? "" : "s"} · avg ${stats.avgTotalMs}ms · p95 ${stats.p95TotalMs}ms · planner avg ${stats.avgPlannerMs}ms · warm ${stats.warmHits} · repairs ${stats.repairs} · ${stateBits.join(" · ")})`;
    const lines = stats.recent.slice(-5).map((m) => {
      const who = [m.engineId, m.model].filter(Boolean).join("/") || m.source;
      const flags = [m.warmSession ? "warm" : "", m.repaired ? "repaired" : "", m.failedSteps ? `${m.failedSteps} failed` : ""].filter(Boolean);
      const kinds = m.stepKinds.length ? ` [${m.stepKinds.join(",")}]` : "";
      const timing = typeof m.plannerMs === "number" ? `${m.totalMs}ms (context ${m.contextMs ?? 0}ms, plan ${m.plannerMs}ms, calls ${m.plannerCalls ?? 1})` : `${m.totalMs}ms`;
      return `- ${m.at} [${m.source}] ${who}: ${m.outcome} in ${timing}${flags.length ? ` (${flags.join(", ")})` : ""}${kinds}`;
    });
    return [header, ...(voiceLine ? [voiceLine] : []), ...lines].join("\n");
  }
}

/** Single-line privacy-safe diagnostic summary suitable for `vibeforge.log`. */
export function formatDiagnosticsLogLine(metric: VibyTurnMetric): string {
  const who = [metric.engineId, metric.model].filter(Boolean).join("/") || "none";
  return `Viby [${metric.source}] engine=${who} outcome=${metric.outcome} totalMs=${metric.totalMs}${typeof metric.plannerMs === "number" ? ` plannerMs=${metric.plannerMs}` : ""}${metric.plannerCalls !== undefined ? ` calls=${metric.plannerCalls} contextMs=${metric.contextMs ?? 0}` : ""} warm=${metric.warmSession ? 1 : 0} repaired=${metric.repaired ? 1 : 0} steps=${metric.stepKinds.length} failed=${metric.failedSteps}${metric.errorKind ? ` err=${metric.errorKind}` : ""}`;
}
