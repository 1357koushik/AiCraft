/**
 * Shared spatial-loop & zero-progress detector used by both the live heartbeat watchdog
 * and post-run efficiency auditing so online and offline checks never drift.
 */

export interface TrajectorySample {
  ms: number;
  pos: [number, number, number];
  dim: string;
  items: Record<string, number>;
}

export interface SpatialLoopConfig {
  /** Minimum rolling window duration before evaluating a loop. Default 150s. */
  minWindowMs?: number;
  /** Maximum rolling window duration kept for evaluation. Default 180s. */
  maxWindowMs?: number;
  /** Minimum total horizontal path length (m) to qualify as walking in a loop. Default 40m. */
  minPathLength?: number;
  /** Bounding-box diameter (m) below which walking >= 40m counts as trapped in a loop. Default 20m. */
  maxBboxDiameter?: number;
  /** Grid cell size (m) for revisit tracking. Default 4m. */
  cellSize?: number;
  /** Revisit ratio threshold for cell-loop detection. Default 0.5. */
  minRevisitRatio?: number;
}

export const DEFAULT_SPATIAL_LOOP_CONFIG: Required<SpatialLoopConfig> = {
  minWindowMs: 150_000,
  maxWindowMs: 180_000,
  minPathLength: 40,
  maxBboxDiameter: 20,
  cellSize: 4,
  minRevisitRatio: 0.5,
};

export interface SpatialLoopResult {
  looped: boolean;
  kind?: 'small_bbox_loop' | 'cell_revisit_loop';
  reason?: string;
  windowMs: number;
  pathLength: number;
  bboxDiameter: number;
  bbox: { minX: number; maxX: number; minZ: number; maxZ: number };
  uniqueCells: number;
  cellTransitions: number;
  revisitRatio: number;
  netReach: number;
  inventoryGained: boolean;
  at: string;
  dim: string;
}

const INCIDENTAL_JUNK_ITEMS = new Set([
  'netherrack',
  'dirt',
  'cobblestone',
  'cobbled_deepslate',
  'gravel',
  'sand',
  'basalt',
  'blackstone',
  'soul_sand',
  'soul_soil',
  'rotten_flesh',
  'wheat_seeds',
  'warped_roots',
  'crimson_roots',
  'crimson_nylium',
  'warped_nylium',
  'tuff',
  'andesite',
  'diorite',
  'granite',
]);

function hasAnyInventoryGain(
  startItems: Record<string, number>,
  endItems: Record<string, number>,
  targetItem?: string,
): boolean {
  for (const [k, v] of Object.entries(endItems)) {
    if (INCIDENTAL_JUNK_ITEMS.has(k) && k !== targetItem) continue;
    const before = Number(startItems[k] ?? 0);
    if (Number(v) > before) return true;
  }
  return false;
}

/**
 * Evaluates a single chronological slice of same-dimension trajectory samples
 * for spatial looping with zero inventory/step progress.
 */
export function evaluateSpatialWindow(
  samples: readonly TrajectorySample[],
  config: SpatialLoopConfig = {},
  opts: { stepProgress?: boolean; excluded?: boolean; targetItem?: string } = {},
): SpatialLoopResult | null {
  const cfg = { ...DEFAULT_SPATIAL_LOOP_CONFIG, ...config };
  if (samples.length < 2) return null;

  const first = samples[0];
  const last = samples[samples.length - 1];
  const windowMs = last.ms - first.ms;

  let pathLength = 0;
  let minX = first.pos[0];
  let maxX = first.pos[0];
  let minZ = first.pos[2];
  let maxZ = first.pos[2];

  const cellKey = (p: [number, number, number]) =>
    `${Math.floor(p[0] / cfg.cellSize)},${Math.floor(p[2] / cfg.cellSize)}`;

  const visited = new Set<string>([cellKey(first.pos)]);
  let prevCell = cellKey(first.pos);
  let cellTransitions = 1;

  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (a.dim !== b.dim) return null;
    pathLength += Math.hypot(b.pos[0] - a.pos[0], b.pos[2] - a.pos[2]);
    minX = Math.min(minX, b.pos[0]);
    maxX = Math.max(maxX, b.pos[0]);
    minZ = Math.min(minZ, b.pos[2]);
    maxZ = Math.max(maxZ, b.pos[2]);
    const ck = cellKey(b.pos);
    visited.add(ck);
    if (ck !== prevCell) {
      cellTransitions++;
      prevCell = ck;
    }
  }

  const bboxDiameter = Math.hypot(maxX - minX, maxZ - minZ);
  const netReach = Math.hypot(last.pos[0] - first.pos[0], last.pos[2] - first.pos[2]);
  const uniqueCells = visited.size;
  const revisitRatio = Math.max(0, 1 - uniqueCells / Math.max(1, cellTransitions));
  const inventoryGained = hasAnyInventoryGain(first.items, last.items, opts.targetItem);
  const base: SpatialLoopResult = {
    looped: false,
    windowMs,
    pathLength: Number(pathLength.toFixed(1)),
    bboxDiameter: Number(bboxDiameter.toFixed(1)),
    bbox: {
      minX: Number(minX.toFixed(1)),
      maxX: Number(maxX.toFixed(1)),
      minZ: Number(minZ.toFixed(1)),
      maxZ: Number(maxZ.toFixed(1)),
    },
    uniqueCells,
    cellTransitions,
    revisitRatio: Number(revisitRatio.toFixed(3)),
    netReach: Number(netReach.toFixed(1)),
    inventoryGained,
    at: new Date(last.ms).toISOString(),
    dim: last.dim,
  };

  if (opts.excluded || opts.stepProgress || windowMs < cfg.minWindowMs || inventoryGained) {
    return base;
  }

  if (pathLength >= cfg.minPathLength && bboxDiameter <= cfg.maxBboxDiameter) {
    return {
      ...base,
      looped: true,
      kind: 'small_bbox_loop',
      reason: `walked ${base.pathLength}m over ${Math.round(windowMs / 1000)}s inside a ${base.bboxDiameter}m box with zero inventory/step progress`,
    };
  }

  if (pathLength >= cfg.minPathLength && revisitRatio >= cfg.minRevisitRatio && uniqueCells >= 2 && netReach <= cfg.maxBboxDiameter) {
    return {
      ...base,
      looped: true,
      kind: 'cell_revisit_loop',
      reason: `walked ${base.pathLength}m revisiting ${uniqueCells} 4x4 cells (revisit=${(revisitRatio * 100).toFixed(0)}%) over ${Math.round(windowMs / 1000)}s with zero progress`,
    };
  }

  return base;
}

/** Filters trajectory samples down to the latest `maxWindowMs` same-dimension rolling window. */
export function trailingSpatialWindow(
  samples: readonly TrajectorySample[],
  maxWindowMs = DEFAULT_SPATIAL_LOOP_CONFIG.maxWindowMs,
): TrajectorySample[] {
  if (!samples.length) return [];
  const last = samples[samples.length - 1];
  const cutoff = last.ms - maxWindowMs;
  const out: TrajectorySample[] = [];
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i];
    if (s.ms < cutoff || s.dim !== last.dim) break;
    out.push(s);
  }
  return out.reverse();
}

/** Scans a full run's trajectory samples and returns non-overlapping detected spatial loops. */
export function findSpatialLoops(
  samples: readonly TrajectorySample[],
  config: SpatialLoopConfig = {},
  isExcludedAt: (ms: number) => boolean = () => false,
  didStepCompleteBetween: (startMs: number, endMs: number) => boolean = () => false,
): SpatialLoopResult[] {
  const cfg = { ...DEFAULT_SPATIAL_LOOP_CONFIG, ...config };
  const found: SpatialLoopResult[] = [];
  let lastLoopEndMs = -Infinity;

  let start = 0;
  for (let end = 1; end < samples.length; end++) {
    while (start < end && (samples[end].ms - samples[start].ms > cfg.maxWindowMs || samples[start].dim !== samples[end].dim)) {
      start++;
    }
    if (samples[end].ms - samples[start].ms < cfg.minWindowMs) continue;
    if (samples[end].ms - lastLoopEndMs < cfg.minWindowMs) continue;
    if (isExcludedAt(samples[end].ms) || isExcludedAt(samples[start].ms)) continue;
    const stepProgress = didStepCompleteBetween(samples[start].ms, samples[end].ms);
    const res = evaluateSpatialWindow(samples.slice(start, end + 1), cfg, { stepProgress });
    if (res?.looped) {
      found.push(res);
      lastLoopEndMs = samples[end].ms;
    }
  }
  return found;
}
