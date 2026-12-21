/**
 * Shared construction-waste & tactic-thrashing detector used by both the live
 * heartbeat watchdog and post-run efficiency auditing.
 *
 * Catches:
 *  - `wasted_construction`: >= 12 nav blocks placed within 120s for < 8m net displacement.
 *  - `multi_dir_bridge`: bridge/breakout/floor_fill blocks radiating in >= 2 cardinal directions
 *    from the same local area (catches `+` and `T` bridges automatically).
 *  - `unnecessary_bridging`: bridge/floor_fill/scaffolding over shallow non-hazard terrain
 *    (`dropBelow <= 2` and not lava/water).
 */

export interface NavBlockEvent {
  ms: number;
  at: string;
  pos: [number, number, number];
  block: string;
  reason: string;
  dropBelow: number;
  hazardBelow: 'lava' | 'water' | 'magma' | null;
}

export interface TacticEvent {
  ms: number;
  at: string;
  from: string;
  to: string;
  reason: string;
  pos?: [number, number, number];
}

export interface ConstructionWasteConfig {
  windowMs?: number;
  minBlocksWasted?: number;
  maxNetDisplacement?: number;
  clusterRadius?: number;
  minDirSpan?: number;
  minBlocksPerDir?: number;
  shallowDropMax?: number;
  minUnnecessaryCount?: number;
}

export const DEFAULT_CONSTRUCTION_WASTE_CONFIG: Required<ConstructionWasteConfig> = {
  windowMs: 120_000,
  minBlocksWasted: 12,
  maxNetDisplacement: 8,
  clusterRadius: 24,
  minDirSpan: 2,
  minBlocksPerDir: 2,
  shallowDropMax: 2,
  minUnnecessaryCount: 2,
};

export interface ConstructionWasteResult {
  wastedConstruction: boolean;
  multiDirBridge: boolean;
  unnecessaryBridging: boolean;
  recentBlockCount: number;
  netDisplacement: number;
  cardinalDirs: string[];
  unnecessaryCount: number;
  reasons: string[];
  primaryTrigger: 'wasted_construction' | 'multi_dir_bridge' | 'unnecessary_bridging' | null;
}

function cardinalDir(dx: number, dz: number): 'N' | 'S' | 'E' | 'W' | null {
  if (Math.hypot(dx, dz) < 2) return null;
  if (Math.abs(dx) >= Math.abs(dz)) return dx > 0 ? 'E' : 'W';
  return dz > 0 ? 'S' : 'N';
}

export function evaluateConstructionWaste(
  navBlocks: readonly NavBlockEvent[],
  config: ConstructionWasteConfig = {},
  nowMs?: number,
): ConstructionWasteResult {
  const cfg = { ...DEFAULT_CONSTRUCTION_WASTE_CONFIG, ...config };
  const reasons: string[] = [];
  if (!navBlocks.length) {
    return {
      wastedConstruction: false,
      multiDirBridge: false,
      unnecessaryBridging: false,
      recentBlockCount: 0,
      netDisplacement: 0,
      cardinalDirs: [],
      unnecessaryCount: 0,
      reasons,
      primaryTrigger: null,
    };
  }

  const latest = navBlocks[navBlocks.length - 1];
  const refMs = nowMs ?? latest.ms;
  const windowBlocks = navBlocks.filter((b) => refMs - b.ms >= 0 && refMs - b.ms <= cfg.windowMs);
  const first = windowBlocks[0] ?? latest;
  const lastInWindow = windowBlocks[windowBlocks.length - 1] ?? latest;
  const netDisplacement = windowBlocks.length
    ? Math.hypot(lastInWindow.pos[0] - first.pos[0], lastInWindow.pos[2] - first.pos[2])
    : 0;

  const wastedConstruction =
    windowBlocks.length >= cfg.minBlocksWasted && netDisplacement < cfg.maxNetDisplacement;
  if (wastedConstruction) {
    reasons.push(
      `placed ${windowBlocks.length} nav blocks in ${Math.round(cfg.windowMs / 1000)}s for only ${netDisplacement.toFixed(1)}m net displacement`,
    );
  }

  // Detect `+` / `T` multi-direction bridge/breakout clusters around the centroid of recent bridge blocks.
  const bridgeBlocks = navBlocks.filter(
    (b) =>
      refMs - b.ms >= 0 &&
      refMs - b.ms <= 180_000 &&
      /^(bridge|breakout|floor_fill)$/.test(b.reason),
  );
  let multiDirBridge = false;
  let cardinalDirs: string[] = [];
  if (bridgeBlocks.length >= cfg.minBlocksPerDir * 2) {
    const cx = bridgeBlocks.reduce((s, b) => s + b.pos[0], 0) / bridgeBlocks.length;
    const cz = bridgeBlocks.reduce((s, b) => s + b.pos[2], 0) / bridgeBlocks.length;
    const near = bridgeBlocks.filter((b) => Math.hypot(b.pos[0] - cx, b.pos[2] - cz) <= cfg.clusterRadius);
    const counts: Record<string, number> = {};
    for (const b of near) {
      const d = cardinalDir(b.pos[0] - cx, b.pos[2] - cz);
      if (d) counts[d] = (counts[d] ?? 0) + 1;
    }
    cardinalDirs = Object.entries(counts)
      .filter(([, n]) => n >= cfg.minBlocksPerDir)
      .map(([d]) => d)
      .sort();
    const hasNS = cardinalDirs.includes('N') || cardinalDirs.includes('S');
    const hasEW = cardinalDirs.includes('E') || cardinalDirs.includes('W');
    if (hasNS && hasEW) {
      multiDirBridge = true;
      reasons.push(
        `multi-direction bridge/breakout radiating along [${cardinalDirs.join(', ')}] around (${Math.round(cx)}, ${Math.round(cz)}) (${near.length} blocks)`,
      );
    }
  }

  // Detect unnecessary bridging over shallow non-hazard drops (dropBelow <= 2 and no lava/water).
  const shallowPool = nowMs !== undefined ? windowBlocks : navBlocks;
  const shallow = shallowPool.filter(
    (b) =>
      /^(bridge|floor_fill|scaffolding)$/.test(b.reason) &&
      b.dropBelow <= cfg.shallowDropMax &&
      !b.hazardBelow,
  );
  const unnecessaryBridging = shallow.length >= cfg.minUnnecessaryCount;
  if (unnecessaryBridging) {
    reasons.push(
      `bridged/scaffolded ${shallow.length} time(s) over shallow non-hazard drops (dropBelow <= ${cfg.shallowDropMax})`,
    );
  }

  const primaryTrigger = multiDirBridge
    ? 'multi_dir_bridge'
    : wastedConstruction
      ? 'wasted_construction'
      : unnecessaryBridging
        ? 'unnecessary_bridging'
        : null;

  return {
    wastedConstruction,
    multiDirBridge,
    unnecessaryBridging,
    recentBlockCount: windowBlocks.length,
    netDisplacement: Number(netDisplacement.toFixed(1)),
    cardinalDirs,
    unnecessaryCount: shallow.length,
    reasons,
    primaryTrigger,
  };
}
