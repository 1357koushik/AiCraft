import { Vec3 } from 'vec3';

/**
 * Where to aim an empty bucket so the server's ray (which stops at the first solid block or source fluid) meets the
 * source at `src` and not rock: candidate points on the source's top surface and sides, each traced from the eye.
 * Underground, the stage 2 run on seed 7 aimed at the surfaces of three cave water sources and the line clipped stone
 * every time. Null when no point of the source can be seen from `eye`.
 */
export type FluidBlockAt = (x: number, y: number, z: number) => { name: string; boundingBox?: string; metadata?: number } | null;

const REACH = 4.5;

function isSource(b: { name: string; metadata?: number } | null, fluid: string): boolean {
  return Boolean(b && b.name === fluid && (b.metadata ?? 0) === 0);
}

/** True when the straight line from `eye` to `to` reaches a source of `fluid` before any solid block. */
export function clearLineToFluid(blockAt: FluidBlockAt, eye: Vec3, to: Vec3, fluid: string): boolean {
  const d = to.minus(eye);
  const len = d.norm();
  if (len > REACH) return false;
  const steps = Math.ceil(len / 0.05);
  const eyeCell = `${Math.floor(eye.x)},${Math.floor(eye.y)},${Math.floor(eye.z)}`;
  for (let i = 1; i <= steps + 2; i++) {
    const t = Math.min(1.02, i / steps);
    const p = eye.plus(d.scaled(t));
    const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    if (key === eyeCell) continue;
    const b = blockAt(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    if (isSource(b, fluid)) return true;
    if (b && b.boundingBox === 'block') return false;
  }
  return false;
}

/** The point to aim at for the source at `src`, or null if none of it can be reached in a straight line. */
export function fluidAimPoint(blockAt: FluidBlockAt, eye: Vec3, src: Vec3, fluid: string): Vec3 | null {
  const top = 0.88;
  const offsets: Array<[number, number, number]> = [[0.5, top, 0.5]];
  for (const a of [0.2, 0.8]) for (const b of [0.2, 0.8]) offsets.push([a, top, b]);
  // The sides, for a source under a ledge or seen from beside it.
  for (const y of [0.5, 0.2]) offsets.push([0.02, y, 0.5], [0.98, y, 0.5], [0.5, y, 0.02], [0.5, y, 0.98]);
  const candidates = offsets.map(([x, y, z]) => src.offset(x, y, z)).sort((a, b) => a.distanceTo(eye) - b.distanceTo(eye));
  return candidates.find((p) => clearLineToFluid(blockAt, eye, p, fluid)) ?? null;
}
