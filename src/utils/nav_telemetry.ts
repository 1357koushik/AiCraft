import { emitTimelineEvent } from './timeline_sink.js';

export type NavBlockReason = 'bridge' | 'breakout' | 'floor_fill' | 'pillar' | 'scaffolding';

export interface DropProbe {
  dropBelow: number;
  hazardBelow: 'lava' | 'water' | 'magma' | null;
}

/** Measures how many non-solid blocks lie beneath `pos` and whether lava, water, or magma lies below. */
export function measureDropBelow(
  blockAt: (x: number, y: number, z: number) => { name?: string; boundingBox?: string } | null | undefined,
  pos: { x: number; y: number; z: number },
  maxScan = 24,
): DropProbe {
  const x = Math.floor(pos.x);
  const y0 = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  const here = blockAt(x, y0, z)?.name ?? '';
  if (/lava/.test(here)) return { dropBelow: 0, hazardBelow: 'lava' };
  if (/water/.test(here)) return { dropBelow: 0, hazardBelow: 'water' };
  if (/magma/.test(here)) return { dropBelow: 0, hazardBelow: 'magma' };
  let dropBelow = 0;
  for (let d = 1; d <= maxScan; d++) {
    const b = blockAt(x, y0 - d, z);
    const name = b?.name ?? '';
    if (/lava/.test(name)) return { dropBelow, hazardBelow: 'lava' };
    if (/water/.test(name)) return { dropBelow, hazardBelow: 'water' };
    if (/magma/.test(name)) return { dropBelow, hazardBelow: 'magma' };
    if (b?.boundingBox === 'block') return { dropBelow, hazardBelow: null };
    dropBelow++;
  }
  return { dropBelow, hazardBelow: null };
}

export function recordNavBlockPlaced(entry: {
  pos: [number, number, number];
  block: string;
  reason: NavBlockReason;
  dropBelow: number;
  hazardBelow: 'lava' | 'water' | 'magma' | null;
  skill?: string;
}): void {
  emitTimelineEvent('place_nav_block', {
    pos: entry.pos,
    block: entry.block,
    reason: entry.reason,
    dropBelow: entry.dropBelow,
    hazardBelow: entry.hazardBelow,
    ...(entry.skill ? { skill: entry.skill } : {}),
  });
}

export function recordTacticEvent(entry: {
  from: string;
  to: string;
  reason: string;
  pos?: [number, number, number];
}): void {
  emitTimelineEvent('tactic_event', {
    from: entry.from,
    to: entry.to,
    reason: entry.reason,
    ...(entry.pos ? { pos: entry.pos } : {}),
  });
}
