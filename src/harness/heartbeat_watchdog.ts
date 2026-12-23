import fs from 'node:fs';
import path from 'node:path';
import type { Bot } from 'mineflayer';
import { body, ReflexTransition, ActiveStepInfo } from '../reflexes/body.js';
import { codeVersion } from './version.js';
import { evaluateSpatialWindow, SpatialLoopResult, trailingSpatialWindow, TrajectorySample } from './spatial_loop.js';
import { ConstructionWasteResult, evaluateConstructionWaste, NavBlockEvent, TacticEvent } from './construction_waste.js';

export interface WatchdogConfig {
  /** Maximum time the bot may move < 0.5 blocks (excluding sleep / smelting). Default 120s. */
  stationaryLimitMs?: number;
  /** Maximum time without a real progress line in plan.log (excluding sleep / smelting). Default 180s. */
  logStallLimitMs?: number;
  /** Minimum movement in blocks to reset the stationary timer. Default 0.5. */
  moveEpsilon?: number;
  /** How often the watchdog checks timestamps against Date.now(). Default 10s. */
  pollIntervalMs?: number;
  /** How many trailing timeline.ndjson and plan.log entries to include in watchdog_dump.json. Default 40. */
  tailSize?: number;
}

export const DEFAULT_WATCHDOG_CONFIG: Required<WatchdogConfig> = {
  stationaryLimitMs: 120_000,
  logStallLimitMs: 180_000,
  moveEpsilon: 0.5,
  pollIntervalMs: 10_000,
  tailSize: 40,
};

export interface HeartbeatSample {
  lastMoveMs: number | null;
  lastMovePos: [number, number, number] | null;
  lastProgressLogMs: number | null;
  lastProgressLogLine: string | null;
  startedAtMs: number;
  /** Latest timestamp when an intentional wait (sleep/smelting/combat) ended, preventing instant post-smelt false aborts. */
  lastExcludedEndedAtMs?: number;
  /** Rolling trajectory samples from timeline.ndjson for spatial-loop detection. */
  trajectory?: TrajectorySample[];
  /** Recent navigation block placement events from timeline.ndjson. */
  navBlocks?: NavBlockEvent[];
  /** Active intentional exemption if the bot is sleeping, smelting, or in combat. */
  excluded: 'sleep' | 'smelting' | 'combat' | null;
}

export interface HeartbeatVerdict {
  trigger: 'stationary' | 'log_stall' | 'loop' | 'construction' | null;
  reason?: string;
  elapsedSinceMoveMs: number;
  elapsedSinceLogMs: number;
  loop?: SpatialLoopResult;
  constructionWaste?: ConstructionWasteResult;
  excluded: 'sleep' | 'smelting' | 'combat' | null;
}

export interface WatchdogDump {
  triggeredAt: string;
  triggerType: 'stationary' | 'log_stall' | 'loop' | 'construction';
  reason: string;
  elapsedSinceMoveMs: number;
  elapsedSinceLogMs: number;
  loop?: SpatialLoopResult;
  constructionWaste?: ConstructionWasteResult;
  recentNavBlocks?: NavBlockEvent[];
  recentTacticEvents?: TacticEvent[];
  commit?: string;
  dirty?: boolean;
  activeStep: (ActiveStepInfo & { elapsedSec: number }) | null;
  activeSkillStack: string[];
  reflex: {
    bodyOwner: string | null;
    holders: string[];
    recentTransitions: ReflexTransition[];
  };
  bot: {
    pos: [number, number, number] | null;
    health: number | null;
    food: number | null;
    oxygen: number | null;
    dimension: string | null;
    heldItem: string | null;
    inventorySummary: Record<string, number>;
  };
  lastTimelineEvents: unknown[];
  lastPlanLogLines: string[];
}

const LOG_TS_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/;
const REFLEX_NOISE_RE = /^\[reflex\] .*: (?:took over|released)$/;

/**
 * Incremental append-only file reader that tracks byte offset and trailing partial line,
 * avoiding full-file `readFileSync` + re-parsing on every watchdog tick. Handles truncation cleanly.
 */
export class IncrementalLineReader {
  private offset = 0;
  private remainder = '';

  get byteOffset(): number {
    return this.offset;
  }

  readNewLines(filePath: string): { lines: string[]; reset: boolean } {
    let size = 0;
    try {
      if (!fs.existsSync(filePath)) return { lines: [], reset: false };
      size = fs.statSync(filePath).size;
    } catch {
      return { lines: [], reset: false };
    }
    let reset = false;
    if (size < this.offset) {
      this.offset = 0;
      this.remainder = '';
      reset = true;
    }
    if (size === this.offset) return { lines: [], reset };

    const toRead = size - this.offset;
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      bytesRead = fs.readSync(fd, buf, 0, toRead, this.offset);
    } catch {
      return { lines: [], reset };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }
    if (bytesRead <= 0) return { lines: [], reset };
    this.offset += bytesRead;
    const chunk = this.remainder + buf.subarray(0, bytesRead).toString('utf8');
    const parts = chunk.split(/\r?\n/);
    this.remainder = parts.pop() ?? '';
    return { lines: parts.filter(Boolean), reset };
  }
}

/** Returns true when a plan.log message represents real progress (ignores pure reflex takeover/release churn). */
export function isProgressLogMessage(msg: string): boolean {
  if (!msg.trim()) return false;
  if (REFLEX_NOISE_RE.test(msg)) return false;
  return true;
}

/** Pure evaluator comparing UTC timestamps against `nowMs`. */
export function evaluateHeartbeat(
  sample: HeartbeatSample,
  nowMs: number,
  config: WatchdogConfig = {},
): HeartbeatVerdict {
  const cfg = { ...DEFAULT_WATCHDOG_CONFIG, ...config };
  const exclEnd = sample.lastExcludedEndedAtMs ?? 0;
  const moveRef = Math.max(sample.lastMoveMs ?? sample.startedAtMs, exclEnd);
  const logRef = Math.max(sample.lastProgressLogMs ?? sample.startedAtMs, exclEnd);
  const elapsedSinceMoveMs = Math.max(0, nowMs - moveRef);
  const elapsedSinceLogMs = Math.max(0, nowMs - logRef);

  if (sample.excluded) {
    return {
      trigger: null,
      elapsedSinceMoveMs,
      elapsedSinceLogMs,
      excluded: sample.excluded,
    };
  }
  if (elapsedSinceMoveMs > cfg.stationaryLimitMs) {
    return {
      trigger: 'stationary',
      reason: `bot moved < ${cfg.moveEpsilon} blocks for ${Math.round(elapsedSinceMoveMs / 1000)}s (limit ${Math.round(cfg.stationaryLimitMs / 1000)}s)`,
      elapsedSinceMoveMs,
      elapsedSinceLogMs,
      excluded: null,
    };
  }
  if (elapsedSinceLogMs > cfg.logStallLimitMs) {
    return {
      trigger: 'log_stall',
      reason: `no plan.log progress line for ${Math.round(elapsedSinceLogMs / 1000)}s (limit ${Math.round(cfg.logStallLimitMs / 1000)}s)`,
      elapsedSinceMoveMs,
      elapsedSinceLogMs,
      excluded: null,
    };
  }
  if (sample.trajectory && sample.trajectory.length >= 2) {
    const window = trailingSpatialWindow(sample.trajectory);
    const loop = evaluateSpatialWindow(window);
    if (loop?.looped) {
      return {
        trigger: 'loop',
        reason: loop.reason ?? 'spatial loop with zero progress',
        elapsedSinceMoveMs,
        elapsedSinceLogMs,
        loop,
        excluded: null,
      };
    }
  }
  if (sample.navBlocks && sample.navBlocks.length > 0) {
    const waste = evaluateConstructionWaste(sample.navBlocks, {}, nowMs);
    if (waste.wastedConstruction || waste.multiDirBridge) {
      return {
        trigger: 'construction',
        reason: waste.reasons.join('; ') || 'wasted construction detected',
        elapsedSinceMoveMs,
        elapsedSinceLogMs,
        constructionWaste: waste,
        excluded: null,
      };
    }
  }
  return {
    trigger: null,
    elapsedSinceMoveMs,
    elapsedSinceLogMs,
    excluded: null,
  };
}

/** Parses UTC timestamped snapshots from timeline.ndjson text to extract the latest movement time, rolling trajectory, and trailing events. */
export function parseTimelineProgress(
  content: string,
  moveEpsilon = DEFAULT_WATCHDOG_CONFIG.moveEpsilon,
  tailSize = DEFAULT_WATCHDOG_CONFIG.tailSize,
): {
  lastMoveMs: number | null;
  lastMovePos: [number, number, number] | null;
  trajectory: TrajectorySample[];
  navBlocks: NavBlockEvent[];
  tacticEvents: TacticEvent[];
  tail: unknown[];
} {
  const lines = content.split(/\r?\n/).filter(Boolean);
  let lastMoveMs: number | null = null;
  let lastMovePos: [number, number, number] | null = null;
  const parsed: unknown[] = [];
  const trajectory: TrajectorySample[] = [];
  const navBlocks: NavBlockEvent[] = [];
  const tacticEvents: TacticEvent[] = [];

  for (const line of lines) {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    parsed.push(ev);
    const ms = Date.parse(ev?.at);
    if (Number.isFinite(ms) && ev?.kind === 'place_nav_block' && Array.isArray(ev.pos)) {
      navBlocks.push({
        ms,
        at: ev.at,
        pos: ev.pos as [number, number, number],
        block: String(ev.block ?? ''),
        reason: String(ev.reason ?? ''),
        dropBelow: Number(ev.dropBelow ?? 0),
        hazardBelow: ev.hazardBelow === 'lava' || ev.hazardBelow === 'water' || ev.hazardBelow === 'magma' ? ev.hazardBelow : null,
        ...(typeof ev.skill === 'string' ? { skill: ev.skill } : {}),
      });
      continue;
    }
    if (Number.isFinite(ms) && ev?.kind === 'tactic_event') {
      tacticEvents.push({
        ms,
        at: ev.at,
        from: String(ev.from ?? ''),
        to: String(ev.to ?? ''),
        reason: String(ev.reason ?? ''),
        ...(Array.isArray(ev.pos) ? { pos: ev.pos as [number, number, number] } : {}),
      });
      continue;
    }
    if (ev?.kind !== 'snapshot' || !Array.isArray(ev.player?.pos)) continue;
    if (!Number.isFinite(ms)) continue;
    const pos = ev.player.pos as [number, number, number];
    trajectory.push({
      ms,
      pos,
      dim: String(ev.player.dimension ?? ''),
      items: (ev.player.items ?? {}) as Record<string, number>,
    });
    if (!lastMovePos) {
      lastMovePos = pos;
      lastMoveMs = ms;
    } else {
      const dist = Math.hypot(pos[0] - lastMovePos[0], pos[1] - lastMovePos[1], pos[2] - lastMovePos[2]);
      if (dist >= moveEpsilon) {
        lastMovePos = pos;
        lastMoveMs = ms;
      }
    }
  }
  return {
    lastMoveMs,
    lastMovePos,
    trajectory: trailingSpatialWindow(trajectory),
    navBlocks: navBlocks.slice(-80),
    tacticEvents: tacticEvents.slice(-40),
    tail: parsed.slice(-tailSize),
  };
}

/** Parses UTC timestamped lines from plan.log text to find the latest real progress line and trailing lines. */
export function parsePlanLogProgress(
  content: string,
  tailSize = DEFAULT_WATCHDOG_CONFIG.tailSize,
): { lastProgressLogMs: number | null; lastProgressLogLine: string | null; tail: string[] } {
  const lines = content.split(/\r?\n/).filter(Boolean);
  let lastProgressLogMs: number | null = null;
  let lastProgressLogLine: string | null = null;

  for (const line of lines) {
    const m = LOG_TS_RE.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[1]);
    if (!Number.isFinite(ms)) continue;
    if (isProgressLogMessage(m[2])) {
      lastProgressLogMs = ms;
      lastProgressLogLine = line;
    }
  }
  return {
    lastProgressLogMs,
    lastProgressLogLine,
    tail: lines.slice(-tailSize),
  };
}

/** Determines whether the bot is currently in an intentional sleep or active furnace smelting wait. */
export function detectIntentionalExclusion(input: {
  isSleeping?: boolean;
  activeStation?: string | null;
  bodyOwner?: string | null;
  skillStack: string[];
  activeStep: ActiveStepInfo | null;
  lastLogLines: string[];
}): 'sleep' | 'smelting' | 'combat' | null {
  if (input.isSleeping || input.skillStack.includes('sleep')) return 'sleep';
  if (input.activeStation && /^(furnace|smoker|blast_furnace)$/.test(input.activeStation)) {
    return 'smelting';
  }
  const station = input.activeStep?.skill === 'use_station' ? String(input.activeStep.args?.station ?? '') : '';
  if (
    input.skillStack.includes('use_station') &&
    (/^(furnace|smoker|blast_furnace)$/.test(station) ||
      input.lastLogLines.slice(-15).some((l) => /use_station \{"station":"(?:furnace|smoker|blast_furnace)"|fuel: put \d+/.test(l)))
  ) {
    return 'smelting';
  }
  if (input.activeStep?.skill === 'shelter' && input.activeStep.args?.until === 'morning') {
    return 'sleep';
  }
  // Nested `shelter {"until":"morning"}` triggered inside another skill (e.g. `obtain food` at dusk).
  if (input.skillStack.includes('shelter')) {
    let waiting = false;
    for (const l of input.lastLogLines) {
      if (/\[shelter\] waiting_for_morning\b/.test(l)) waiting = true;
      else if (/\[shelter\] wait_done\b|\[plan\] step \S+ ->/.test(l)) waiting = false;
    }
    if (waiting) return 'sleep';
  }
  // Only suppress during active short-lived combat reflexes, never for the entire duration of `hunt` or `fight_dragon`.
  if (input.bodyOwner === 'fight' || input.bodyOwner === 'flee') {
    return 'combat';
  }
  return null;
}

export function buildWatchdogDump(opts: {
  triggerType: 'stationary' | 'log_stall' | 'loop' | 'construction';
  reason: string;
  elapsedSinceMoveMs: number;
  elapsedSinceLogMs: number;
  loop?: SpatialLoopResult;
  constructionWaste?: ConstructionWasteResult;
  recentNavBlocks?: NavBlockEvent[];
  recentTacticEvents?: TacticEvent[];
  bot: Bot | null;
  nowMs?: number;
  lastTimelineEvents: unknown[];
  lastPlanLogLines: string[];
}): WatchdogDump {
  const nowMs = opts.nowMs ?? Date.now();
  const ver = codeVersion();
  const b: any = opts.bot;
  const invSummary: Record<string, number> = {};
  try {
    for (const it of b?.inventory?.items?.() ?? []) {
      invSummary[it.name] = (invSummary[it.name] ?? 0) + Number(it.count ?? 1);
    }
  } catch {
    // bot may be disconnecting
  }
  const pos: [number, number, number] | null = b?.entity?.position
    ? [Number(b.entity.position.x.toFixed(2)), Number(b.entity.position.y.toFixed(2)), Number(b.entity.position.z.toFixed(2))]
    : null;
  const step = body.activeStep;
  return {
    triggeredAt: new Date(nowMs).toISOString(),
    triggerType: opts.triggerType,
    reason: opts.reason,
    elapsedSinceMoveMs: opts.elapsedSinceMoveMs,
    elapsedSinceLogMs: opts.elapsedSinceLogMs,
    ...(opts.loop ? { loop: opts.loop } : {}),
    ...(opts.constructionWaste ? { constructionWaste: opts.constructionWaste } : {}),
    ...(opts.recentNavBlocks?.length ? { recentNavBlocks: opts.recentNavBlocks } : {}),
    ...(opts.recentTacticEvents?.length ? { recentTacticEvents: opts.recentTacticEvents } : {}),
    commit: ver.commit,
    dirty: ver.dirty,
    activeStep: step
      ? {
          ...step,
          elapsedSec: Math.round((nowMs - step.startedAtMs) / 1000),
        }
      : null,
    activeSkillStack: [...body.skillStack],
    reflex: {
      bodyOwner: body.reason,
      holders: body.activeHolders,
      recentTransitions: [...body.recentTransitions],
    },
    bot: {
      pos,
      health: typeof b?.health === 'number' ? b.health : null,
      food: typeof b?.food === 'number' ? b.food : null,
      oxygen: typeof b?.oxygenLevel === 'number' ? b.oxygenLevel : null,
      dimension: b?.game?.dimension ? String(b.game.dimension) : null,
      heldItem: b?.heldItem?.name ?? null,
      inventorySummary: invSummary,
    },
    lastTimelineEvents: opts.lastTimelineEvents,
    lastPlanLogLines: opts.lastPlanLogLines,
  };
}

export function startHeartbeatWatchdog(opts: {
  runDir: string;
  logFilePath: string;
  timelinePath: string;
  getBot: () => Bot | null;
  onTrigger: (dump: WatchdogDump, dumpPath: string) => void;
  config?: WatchdogConfig;
}): () => void {
  const cfg = { ...DEFAULT_WATCHDOG_CONFIG, ...(opts.config ?? {}) };
  const startedAtMs = Date.now();
  let stopped = false;
  let fired = false;
  let wasExcluded = false;
  let lastExcludedEndedAtMs = 0;

  const tlReader = new IncrementalLineReader();
  const logReader = new IncrementalLineReader();

  let lastMoveMs: number | null = null;
  let lastMovePos: [number, number, number] | null = null;
  let trajectory: TrajectorySample[] = [];
  let navBlocks: NavBlockEvent[] = [];
  let tacticEvents: TacticEvent[] = [];
  let tlTail: unknown[] = [];

  let lastProgressLogMs: number | null = null;
  let lastProgressLogLine: string | null = null;
  let logTail: string[] = [];

  const timer = setInterval(() => {
    if (stopped || fired) return;
    const nowMs = Date.now();

    const tlRead = tlReader.readNewLines(opts.timelinePath);
    if (tlRead.reset) {
      lastMoveMs = null;
      lastMovePos = null;
      trajectory = [];
      navBlocks = [];
      tacticEvents = [];
      tlTail = [];
    }
    for (const line of tlRead.lines) {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      tlTail.push(ev);
      if (tlTail.length > cfg.tailSize) tlTail.splice(0, tlTail.length - cfg.tailSize);
      const ms = Date.parse(ev?.at);
      if (Number.isFinite(ms) && ev?.kind === 'place_nav_block' && Array.isArray(ev.pos)) {
        navBlocks.push({
          ms,
          at: ev.at,
          pos: ev.pos as [number, number, number],
          block: String(ev.block ?? ''),
          reason: String(ev.reason ?? ''),
          dropBelow: Number(ev.dropBelow ?? 0),
          hazardBelow: ev.hazardBelow === 'lava' || ev.hazardBelow === 'water' || ev.hazardBelow === 'magma' ? ev.hazardBelow : null,
          ...(typeof ev.skill === 'string' ? { skill: ev.skill } : {}),
        });
        if (navBlocks.length > 80) navBlocks.splice(0, navBlocks.length - 80);
        continue;
      }
      if (Number.isFinite(ms) && ev?.kind === 'tactic_event') {
        tacticEvents.push({
          ms,
          at: ev.at,
          from: String(ev.from ?? ''),
          to: String(ev.to ?? ''),
          reason: String(ev.reason ?? ''),
          ...(Array.isArray(ev.pos) ? { pos: ev.pos as [number, number, number] } : {}),
        });
        if (tacticEvents.length > 40) tacticEvents.splice(0, tacticEvents.length - 40);
        continue;
      }
      if (ev?.kind !== 'snapshot' || !Array.isArray(ev.player?.pos)) continue;
      if (!Number.isFinite(ms)) continue;
      const pos = ev.player.pos as [number, number, number];
      trajectory.push({
        ms,
        pos,
        dim: String(ev.player.dimension ?? ''),
        items: (ev.player.items ?? {}) as Record<string, number>,
      });
      if (!lastMovePos) {
        lastMovePos = pos;
        lastMoveMs = ms;
      } else {
        const dist = Math.hypot(pos[0] - lastMovePos[0], pos[1] - lastMovePos[1], pos[2] - lastMovePos[2]);
        if (dist >= cfg.moveEpsilon) {
          lastMovePos = pos;
          lastMoveMs = ms;
        }
      }
    }
    if (tlRead.lines.length > 0 && trajectory.length > 0) {
      trajectory = trailingSpatialWindow(trajectory);
    }

    const logRead = logReader.readNewLines(opts.logFilePath);
    if (logRead.reset) {
      lastProgressLogMs = null;
      lastProgressLogLine = null;
      logTail = [];
    }
    for (const line of logRead.lines) {
      logTail.push(line);
      if (logTail.length > cfg.tailSize) logTail.splice(0, logTail.length - cfg.tailSize);
      const m = LOG_TS_RE.exec(line);
      if (!m) continue;
      const ms = Date.parse(m[1]);
      if (!Number.isFinite(ms)) continue;
      if (isProgressLogMessage(m[2])) {
        lastProgressLogMs = ms;
        lastProgressLogLine = line;
      }
    }

    const bot = opts.getBot();
    const excluded = detectIntentionalExclusion({
      isSleeping: Boolean((bot as any)?.isSleeping),
      activeStation: body.activeStation,
      bodyOwner: body.reason,
      skillStack: body.skillStack,
      activeStep: body.activeStep,
      lastLogLines: logTail,
    });
    if (wasExcluded && !excluded) {
      lastExcludedEndedAtMs = nowMs;
    }
    wasExcluded = excluded !== null;
    const verdict = evaluateHeartbeat(
      {
        lastMoveMs,
        lastMovePos,
        lastProgressLogMs,
        lastProgressLogLine,
        startedAtMs,
        lastExcludedEndedAtMs,
        trajectory,
        navBlocks,
        excluded,
      },
      nowMs,
      cfg,
    );
    if (!verdict.trigger || !verdict.reason) return;
    fired = true;
    const dump = buildWatchdogDump({
      triggerType: verdict.trigger,
      reason: verdict.reason,
      elapsedSinceMoveMs: verdict.elapsedSinceMoveMs,
      elapsedSinceLogMs: verdict.elapsedSinceLogMs,
      loop: verdict.loop,
      constructionWaste: verdict.constructionWaste,
      recentNavBlocks: navBlocks.slice(-30),
      recentTacticEvents: tacticEvents.slice(-30),
      bot,
      nowMs,
      lastTimelineEvents: [...tlTail],
      lastPlanLogLines: [...logTail],
    });
    const dumpPath = path.join(opts.runDir, 'watchdog_dump.json');
    try {
      fs.writeFileSync(dumpPath, JSON.stringify(dump, null, 2));
    } catch {
      // best effort write
    }
    opts.onTrigger(dump, dumpPath);
  }, cfg.pollIntervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
