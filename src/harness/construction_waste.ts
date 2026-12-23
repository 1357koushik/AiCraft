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
  skill?: string;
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
  minUnnecessaryCount: 4,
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

  // Detect `+` / `T` multi-direction bridge/breakout clusters by splitting into contiguous bridge arms
  // and checking perpendicular dominant arm directions in the same local area & elevation band.
  // Parallel straight bridges (e.g. three eastbound bridges at different z/y) share one direction (`E`) and pass.
  const bridgeBlocks = navBlocks.filter(
    (b) =>
      refMs - b.ms >= 0 &&
      refMs - b.ms <= 180_000 &&
      /^(bridge|breakout|floor_fill)$/.test(b.reason),
  );
  let multiDirBridge = false;
  let cardinalDirs: string[] = [];
  if (bridgeBlocks.length >= cfg.minBlocksPerDir * 2) {
    interface BridgeArm {
      blocks: NavBlockEvent[];
      dir: 'N' | 'S' | 'E' | 'W';
      ux: number;
      uz: number;
      cx: number;
      cy: number;
      cz: number;
    }
    const rawArms: NavBlockEvent[][] = [];
    for (const b of bridgeBlocks) {
      const cur = rawArms[rawArms.length - 1];
      if (!cur) {
        rawArms.push([b]);
        continue;
      }
      const prev = cur[cur.length - 1];
      const flat = Math.hypot(b.pos[0] - prev.pos[0], b.pos[2] - prev.pos[2]);
      const dy = Math.abs(b.pos[1] - prev.pos[1]);
      if (flat <= 3.5 && dy <= 1 && b.ms - prev.ms <= 15_000) {
        cur.push(b);
      } else {
        rawArms.push([b]);
      }
    }
    const arms: BridgeArm[] = [];
    for (const armBlocks of rawArms) {
      if (armBlocks.length < cfg.minBlocksPerDir) continue;
      const firstB = armBlocks[0];
      const lastB = armBlocks[armBlocks.length - 1];
      const dx = lastB.pos[0] - firstB.pos[0];
      const dz = lastB.pos[2] - firstB.pos[2];
      const len = Math.hypot(dx, dz);
      if (len < 1) continue;
      const dir = Math.abs(dx) >= Math.abs(dz) ? (dx > 0 ? 'E' : 'W') : dz > 0 ? 'S' : 'N';
      arms.push({
        blocks: armBlocks,
        dir,
        ux: dx / len,
        uz: dz / len,
        cx: armBlocks.reduce((s, x) => s + x.pos[0], 0) / armBlocks.length,
        cy: armBlocks.reduce((s, x) => s + x.pos[1], 0) / armBlocks.length,
        cz: armBlocks.reduce((s, x) => s + x.pos[2], 0) / armBlocks.length,
      });
    }
    if (arms.length > 0) {
      const allDirs = [...new Set(arms.map((a) => a.dir))].sort();
      const clusterCx = arms.reduce((s, a) => s + a.cx, 0) / arms.length;
      const clusterCy = arms.reduce((s, a) => s + a.cy, 0) / arms.length;
      const clusterCz = arms.reduce((s, a) => s + a.cz, 0) / arms.length;
      const localArms = arms.filter(
        (a) => Math.hypot(a.cx - clusterCx, a.cz - clusterCz) <= Math.min(cfg.clusterRadius, 12) && Math.abs(a.cy - clusterCy) <= 4,
      );
      const localDirs = [...new Set(localArms.map((a) => a.dir))].sort();
      const hasNS = localDirs.includes('N') || localDirs.includes('S');
      const hasEW = localDirs.includes('E') || localDirs.includes('W');
      // Require genuinely perpendicular arm headings (|dot| < 0.5, ~60-120 deg apart) so a single
      // straight diagonal stair-step bridge split across a drop does not false-positive as [E, N].
      let hasPerpendicularArms = false;
      for (let i = 0; i < localArms.length && !hasPerpendicularArms; i++) {
        for (let j = i + 1; j < localArms.length; j++) {
          const dot = localArms[i].ux * localArms[j].ux + localArms[i].uz * localArms[j].uz;
          if (Math.abs(dot) < 0.5) {
            hasPerpendicularArms = true;
            break;
          }
        }
      }
      const countBlocks = localArms.reduce((s, a) => s + a.blocks.length, 0);
      if (hasNS && hasEW && hasPerpendicularArms && countBlocks >= 8) {
        multiDirBridge = true;
        cardinalDirs = localDirs;
        reasons.push(
          `multi-direction bridge/breakout radiating along [${cardinalDirs.join(', ')}] around (${Math.round(clusterCx)}, ${Math.round(clusterCz)}) (${countBlocks} blocks)`,
        );
      } else {
        cardinalDirs = allDirs;
      }
    }
  }

  // Detect unnecessary bridging over shallow non-hazard drops (dropBelow <= 2 and no lava/water).
  // Level tunnel pothole fills (`floor_fill` from `tunnelToward` with `dropBelow <= 1`) are exempt.
  const shallowPool = nowMs !== undefined ? windowBlocks : navBlocks;
  const shallow = shallowPool.filter(
    (b) =>
      /^(bridge|floor_fill|scaffolding)$/.test(b.reason) &&
      b.dropBelow <= cfg.shallowDropMax &&
      !b.hazardBelow &&
      !(b.reason === 'floor_fill' && b.skill === 'tunnelToward' && b.dropBelow <= 1),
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
