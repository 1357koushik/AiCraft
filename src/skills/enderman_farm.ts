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
