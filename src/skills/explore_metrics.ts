import { emitTimelineEvent } from '../utils/timeline_sink.js';

export interface ExploreMetricsSnapshot {
  target: string;
  dimension: string;
  elapsedSec: number;
  legs: number;
  okLegs: number;
  failedLegs: number;
  walkedBlocks: number;
  reach: number;
  reachDeltaPerMin: number;
  chasmRejections: number;
  skippedLegs: number;
  breakoutAttempts: number;
  breakoutGains: number;
  outcome?: string;
}

/**
 * Tracks compact structured exploration metrics inside `explore_for` and emits
 * them to `timeline.ndjson` (and optional log output) so Nether routing issues
 * are diagnosed from data rather than guessing constants.
 */
export class ExploreMetricsTracker {
  private readonly startedAtMs: number;
  chasmRejections = 0;
  skippedLegs = 0;
  breakoutAttempts = 0;
  breakoutGains = 0;
  legs = 0;
  okLegs = 0;
  failedLegs = 0;

  constructor(
    readonly target: string,
    readonly dimension: string,
    startedAtMs = Date.now(),
  ) {
    this.startedAtMs = startedAtMs;
  }

  recordChasmSkip(): void {
    this.chasmRejections++;
    this.skippedLegs++;
  }

  recordLeg(ok: boolean): void {
    this.legs++;
    if (ok) this.okLegs++;
    else this.failedLegs++;
  }

  recordBreakout(gainedReach: boolean): void {
    this.breakoutAttempts++;
    if (gainedReach) this.breakoutGains++;
  }

  snapshot(walkedBlocks: number, reach: number, outcome?: string, nowMs = Date.now()): ExploreMetricsSnapshot {
    const elapsedSec = Math.max(0, Math.round((nowMs - this.startedAtMs) / 1000));
    const elapsedMin = Math.max(elapsedSec / 60, 1 / 60);
    const reachDeltaPerMin = Number((reach / elapsedMin).toFixed(1));
    return {
      target: this.target,
      dimension: this.dimension,
      elapsedSec,
      legs: this.legs,
      okLegs: this.okLegs,
      failedLegs: this.failedLegs,
      walkedBlocks: Math.round(walkedBlocks),
      reach: Math.round(reach),
      reachDeltaPerMin,
      chasmRejections: this.chasmRejections,
      skippedLegs: this.skippedLegs,
      breakoutAttempts: this.breakoutAttempts,
      breakoutGains: this.breakoutGains,
      ...(outcome ? { outcome } : {}),
    };
  }

  emit(walkedBlocks: number, reach: number, outcome?: string): ExploreMetricsSnapshot {
    const snap = this.snapshot(walkedBlocks, reach, outcome);
    emitTimelineEvent('explore_metrics', { ...snap });
    return snap;
  }
}
