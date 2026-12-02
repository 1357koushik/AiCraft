import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { dataDir } from '../utils/paths.js';

/**
 * Layered parametric design language, bill-of-materials calculator, golem pattern builder,
 * and on-disk section progress tracker for large builds (ROADMAP.md Phase 6, CAPABILITIES.md 8 & 32).
 */

const Int = z.number().int();
const RelVec = z.tuple([Int, Int, Int]);
const BlockId = z.string().min(1).transform((s) => s.trim().toLowerCase().replace(/^minecraft:/, ''));

export const ShapeSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('box'), from: RelVec, to: RelVec, block: BlockId, hollow: z.boolean().default(false) }),
  z.object({ kind: z.literal('cylinder'), center: RelVec, radius: z.number().min(1).max(64), height: Int.min(1).max(256), block: BlockId, hollow: z.boolean().default(false) }),
  z.object({ kind: z.literal('cone'), center: RelVec, baseRadius: z.number().min(1).max(64), topRadius: z.number().min(0).max(64).default(0), height: Int.min(1).max(256), block: BlockId, hollow: z.boolean().default(true) }),
  z.object({ kind: z.literal('ring'), center: RelVec, radius: z.number().min(1).max(64), block: BlockId }),
  z.object({ kind: z.literal('line'), from: RelVec, to: RelVec, block: BlockId }),
  z.object({ kind: z.literal('blocks'), blocks: z.array(z.object({ dx: Int, dy: Int, dz: Int, block: BlockId })) }),
]);
export type ShapeSpec = z.infer<typeof ShapeSpecSchema>;

export const DesignSpecSchema = z.object({
  id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  origin: z.object({ x: Int, y: Int, z: Int }),
  layers: z.array(ShapeSpecSchema).min(1).max(256),
});
export type DesignSpec = z.infer<typeof DesignSpecSchema>;

export interface BlueprintBlock {
  x: number;
  y: number;
  z: number;
  block: string;
}

const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;

function expandShape(shape: ShapeSpec, put: (dx: number, dy: number, dz: number, block: string) => void): void {
  if (shape.kind === 'blocks') {
    for (const b of shape.blocks) put(b.dx, b.dy, b.dz, b.block);
    return;
  }
  if (shape.kind === 'box') {
    const [x0, y0, z0] = [0, 1, 2].map((i) => Math.min(shape.from[i], shape.to[i]));
    const [x1, y1, z1] = [0, 1, 2].map((i) => Math.max(shape.from[i], shape.to[i]));
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          if (shape.hollow && x > x0 && x < x1 && y > y0 && y < y1 && z > z0 && z < z1) continue;
          put(x, y, z, shape.block);
        }
      }
    }
    return;
  }
  if (shape.kind === 'ring') {
    const [cx, cy, cz] = shape.center;
    const r = Math.ceil(shape.radius);
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        const d = Math.hypot(dx, dz);
        if (d <= shape.radius + 0.5 && d >= shape.radius - 0.85) put(cx + dx, cy, cz + dz, shape.block);
      }
    }
    return;
  }
  if (shape.kind === 'cylinder' || shape.kind === 'cone') {
    const [cx, cy, cz] = shape.center;
    for (let dy = 0; dy < shape.height; dy++) {
      const t = shape.height === 1 ? 0 : dy / (shape.height - 1);
      const rad = shape.kind === 'cylinder' ? shape.radius : shape.baseRadius + (shape.topRadius - shape.baseRadius) * t;
      const r = Math.ceil(rad);
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          const d = Math.hypot(dx, dz);
          if (d > rad + 0.45) continue;
          if (shape.hollow && rad > 1.2 && d < rad - 0.95) continue;
          put(cx + dx, cy + dy, cz + dz, shape.block);
        }
      }
    }
    return;
  }
  if (shape.kind === 'line') {
    const [x0, y0, z0] = shape.from;
    const [x1, y1, z1] = shape.to;
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0), 1);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      put(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), Math.round(z0 + (z1 - z0) * t), shape.block);
    }
  }
}

/**
 * Expands a DesignSpec into concrete world coordinates, deduplicated (later layers override earlier ones;
 * explicit `air` carves out blocks), sorted bottom-up for stable placement.
 */
export function compileDesign(spec: DesignSpec): BlueprintBlock[] {
  const map = new Map<string, BlueprintBlock>();
  const put = (dx: number, dy: number, dz: number, block: string) => {
    const x = spec.origin.x + dx;
    const y = spec.origin.y + dy;
    const z = spec.origin.z + dz;
    const k = keyOf(x, y, z);
    if (block === 'air' || block === 'cave_air' || block === 'void_air') map.delete(k);
    else map.set(k, { x, y, z, block });
  };
  for (const layer of spec.layers) expandShape(layer, put);
  return [...map.values()].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
}

/** Counts every required block item across a blueprint. */
export function billOfMaterials(blocks: ReadonlyArray<BlueprintBlock>): Record<string, number> {
  const bom: Record<string, number> = {};
  for (const b of blocks) {
    if (b.block === 'air') continue;
    bom[b.block] = (bom[b.block] ?? 0) + 1;
  }
  return bom;
}

/** Missing items between a bill of materials and the current inventory counts. */
export function missingMaterials(bom: Record<string, number>, have: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [item, need] of Object.entries(bom)) {
    const short = need - (have[item] ?? 0);
    if (short > 0) out[item] = short;
  }
  return out;
}

/**
 * Exact block placement sequence for spawning a golem. Body blocks go first; the carved_pumpkin goes LAST
 * because placing it transforms the structure into the golem entity.
 */
export function golemBlueprint(kind: 'snow_golem' | 'iron_golem', origin: { x: number; y: number; z: number }): BlueprintBlock[] {
  const { x, y, z } = origin;
  if (kind === 'snow_golem') {
    return [
      { x, y, z, block: 'snow_block' },
      { x, y: y + 1, z, block: 'snow_block' },
      { x, y: y + 2, z, block: 'carved_pumpkin' },
    ];
  }
  return [
    { x, y, z, block: 'iron_block' },
    { x, y: y + 1, z, block: 'iron_block' },
    { x: x - 1, y: y + 1, z, block: 'iron_block' },
    { x: x + 1, y: y + 1, z, block: 'iron_block' },
    { x, y: y + 2, z, block: 'carved_pumpkin' },
  ];
}

// ---------------------------------------------------------------------------------------------
// Resumable build progress (persisted per build id so multi-thousand-block builds survive restarts)
// ---------------------------------------------------------------------------------------------

export interface BuildProgress {
  id: string;
  total: number;
  completed: string[];
  updatedAt: number;
}

export function buildProgressPath(id: string, dir = dataDir('builds')): string {
  return path.join(dir, `${id}.json`);
}

export function loadBuildProgress(id: string, dir = dataDir('builds')): BuildProgress | null {
  const file = buildProgressPath(id, dir);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as BuildProgress;
  } catch {
    return null;
  }
}

export function saveBuildProgress(progress: BuildProgress, dir = dataDir('builds')): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(buildProgressPath(progress.id, dir), JSON.stringify(progress, null, 2));
}

export function clearBuildProgress(id: string, dir = dataDir('builds')): void {
  const file = buildProgressPath(id, dir);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}
