import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { SkillContext } from './contract.js';
import { equipItem } from './equip.js';

/** Solid blocks allowed for a 3x3 Enderman overhead canopy. */
export const ENDERMAN_ROOF_BLOCKS = [
  'cobblestone',
  'netherrack',
  'cobbled_deepslate',
  'blackstone',
  'basalt',
  'stone',
  'dirt',
  'warped_nylium',
  'oak_planks',
  'spruce_planks',
] as const;

const AIR_LIKE = /^(air|cave_air|void_air)$/;

/**
 * Returns the 9 cells forming a 3x3 ceiling at `y + 2` above `center` (2-block headroom:
 * players fit safely underneath while 2.9-tall Endermen cannot step in).
 */
export function planEndermanRoof(center: Vec3): Vec3[] {
  const c = center.floored();
  const order: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];
  return order.map(([dx, dz]) => c.offset(dx, 2, dz));
}

/** True when any lava block exists within `radius` blocks horizontally (and +-2 vertically) of `pos`. */
export function hasLavaNearPos(blockAt: (p: Vec3) => any, pos: Vec3, radius = 3): boolean {
  const c = pos.floored();
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -2; dy <= 1; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const name = String(blockAt(c.offset(dx, dy, dz))?.name ?? '');
        if (/lava/.test(name)) return true;
      }
    }
  }
  return false;
}

/**
 * Restricts drop pickup near lava strictly to `ender_pearl` so the bot never walks toward lava
 * chasing incidental `warped_stem`, `netherrack`, or junk drops.
 */
export function isSafePearlDrop(itemName: string | undefined, nearLava: boolean): boolean {
  if (!itemName) return false;
  if (nearLava) return itemName === 'ender_pearl';
  return true;
}

/** True when the bot arrived below a `warped_nylium` floor (e.g. y=37 lava bridge vs y=51 forest). */
export function needsClimbToWarpedFloor(botY: number, floorY: number | null, minDiff = 3): boolean {
  return floorY !== null && floorY > botY + minDiff;
}

/** Finds the nearest standable `warped_nylium` floor target (standing Y = nylium.y + 1) above or around `bot`. */
export function findNearestWarpedFloorTarget(
  bot: any,
  maxDistance = 32,
): { x: number; y: number; z: number } | null {
  if (typeof bot?.findBlock !== 'function' || !bot?.entity?.position) return null;
  const nylium = bot.findBlock({
    matching: (b: any) => b?.name === 'warped_nylium',
    maxDistance,
    useExtraInfo: (b: any) => {
      if (!b?.position) return false;
      const a1 = bot.blockAt(b.position.offset(0, 1, 0));
      const a2 = bot.blockAt(b.position.offset(0, 2, 0));
      return (!a1 || AIR_LIKE.test(a1.name ?? '')) && (!a2 || AIR_LIKE.test(a2.name ?? ''));
    },
  }) ?? bot.findBlock({
    matching: (b: any) => b?.name === 'warped_nylium',
    maxDistance,
  });
  if (!nylium?.position) return null;
  return { x: nylium.position.x, y: nylium.position.y + 1, z: nylium.position.z };
}

function pickRoofBlock(bot: any): string | null {
  for (const name of ENDERMAN_ROOF_BLOCKS) {
    if (bot.inventory?.items?.().some((i: any) => i.name === name && i.count > 0)) return name;
  }
  return null;
}

/**
 * Quickly places missing blocks of a 3x3 roof at `y+2` above `spot` using an adjacent support block if present.
 * Returns true when at least the center + 4 cardinal roof blocks are solid (full 2-block headroom shelter).
 */
export async function buildEndermanRoof(ctx: SkillContext, spot: Vec3): Promise<boolean> {
  const bot: any = ctx.bot;
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return false;
  const cells = planEndermanRoof(spot);
  for (const cell of cells) {
    if (ctx.signal.aborted || body.reflexActive) break;
    const existing = bot.blockAt(cell);
    if (existing?.boundingBox === 'block') continue;
    if (existing && !AIR_LIKE.test(existing.name ?? '')) continue;
    const refOffset = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, 1, 0]].find(([dx, dy, dz]) => {
      return bot.blockAt(cell.offset(dx, dy, dz))?.boundingBox === 'block';
    });
    if (!refOffset) continue;
    const [dx, dy, dz] = refOffset;
    const ref = bot.blockAt(cell.offset(dx, dy, dz));
    const blk = pickRoofBlock(bot);
    if (!ref || !blk) continue;
    try {
      await equipItem(bot, blk, 'hand');
      await placeBlockWithTimeout(bot, ref, new Vec3(-dx, -dy, -dz), 1500);
    } catch {
      // continue filling other roof cells
    }
  }
  const required = cells.slice(0, 5); // center + 4 cardinals
  return required.every((p) => bot.blockAt(p)?.boundingBox === 'block');
}
