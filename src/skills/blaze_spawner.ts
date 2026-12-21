import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { SkillContext } from './contract.js';
import { equipItem } from './equip.js';

/** Blast-resistant solid blocks preferred for blaze spawner shield walls. */
export const BUNKER_BLOCKS = [
  'cobblestone',
  'cobbled_deepslate',
  'blackstone',
  'basalt',
  'stone',
  'nether_bricks',
  'netherrack',
] as const;

const AIR_LIKE = /^(air|cave_air|void_air)$/;

/**
 * Plans a 2-high L-shaped corner shield wall between `stand` and `spawner` so the bot can block blaze
 * fireball volleys and step out to melee between volleys.
 */
export function planBlazeBunkerWalls(spawner: Vec3, stand: Vec3): Vec3[] {
  const sf = stand.floored();
  const dxRaw = spawner.x - stand.x;
  const dzRaw = spawner.z - stand.z;
  const primaryX = Math.abs(dxRaw) >= Math.abs(dzRaw);
  const fx = primaryX ? Math.sign(dxRaw || 1) : 0;
  const fz = primaryX ? 0 : Math.sign(dzRaw || 1);
  // Perpendicular flank block creates a corner cover against angled shots.
  const sx = primaryX ? 0 : 1;
  const sz = primaryX ? 1 : 0;

  const frontBase = sf.offset(fx, 0, fz);
  const sideBase = frontBase.offset(sx, 0, sz);
  return [
    frontBase,
    frontBase.offset(0, 1, 0),
    sideBase,
    sideBase.offset(0, 1, 0),
  ];
}

/** True when fewer than two shield blocks are still standing in the planned bunker wall. */
export function shouldRebuildBlazeBunker(blockAt: (p: Vec3) => any, wallCells: Vec3[]): boolean {
  let solid = 0;
  for (const p of wallCells) {
    if (blockAt(p)?.boundingBox === 'block') solid++;
  }
  return solid < 2;
}

function pickBunkerBlock(bot: any): string | null {
  for (const name of BUNKER_BLOCKS) {
    if (bot.inventory?.items?.().some((i: any) => i.name === name && i.count > 0)) return name;
  }
  return null;
}

/**
 * Builds or repairs a 2-high corner shield wall facing a blaze spawner using centralized block-placement timeouts.
 * Returns the number of blocks placed.
 */
export async function buildBlazeBunker(
  ctx: SkillContext,
  spawner: Vec3,
  note: (msg: string) => void = () => undefined,
): Promise<number> {
  const bot: any = ctx.bot;
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return 0;
  const walls = planBlazeBunkerWalls(spawner, bot.entity.position);
  if (!shouldRebuildBlazeBunker((p) => bot.blockAt(p), walls)) return 0;

  let placed = 0;
  for (const cell of walls) {
    if (ctx.signal.aborted || body.reflexActive) break;
    const existing = bot.blockAt(cell);
    if (existing?.boundingBox === 'block') continue;
    if (existing && !AIR_LIKE.test(existing.name ?? '') && !/fire/.test(existing.name ?? '')) continue;
    const below = bot.blockAt(cell.offset(0, -1, 0));
    if (!below || below.boundingBox !== 'block') continue;
    const blk = pickBunkerBlock(bot);
    if (!blk) break;
    try {
      await equipItem(bot, blk, 'hand');
      await placeBlockWithTimeout(bot, below, new Vec3(0, 1, 0), 1500);
      placed++;
    } catch {
      // skip obstructed cell and keep placing remaining cover
    }
  }
  if (placed > 0) {
    note(`built ${placed} block(s) of 2-high blaze corner bunker facing spawner at ${spawner.floored()}`);
  }
  return placed;
}
