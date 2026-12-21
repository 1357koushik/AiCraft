import { z } from 'zod';
import { body } from '../reflexes/body.js';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { bestWeaponInHand, dropAhead } from '../reflexes/guard.js';
import { canJumpCrit, hasBowAndArrows, meleeStrike, shootBowAt } from '../reflexes/combat.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { equipItem } from './equip.js';
import { goToSkill, travel } from './go_to.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';
import { consumeWithTimeout, digWithTimeout, placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { equipFastest } from './dig_stairs.js';

/**
 * fight_dragon: End combat skill that bridges void gaps from the obsidian spawn platform toward (0, y, 0),
 * destroys `end_crystal`s (bow or close melee), avoids `area_effect_cloud` dragon breath hazards,
 * shoots the airborne dragon with a bow when possible, and strikes with melee when perched over the center
 * fountain `(0, y, 0)` until `ender_dragon` dies (or all crystals are cleared when `crystalsOnly: true`).
 */

const Args = z.object({
  timeoutSec: z.number().int().min(30).max(1800).default(360),
  crystalsOnly: z.boolean().default(false),
  /**
   * Strike the perched dragon's head in melee (on top of shooting it in flight). On by default again: bow-only fights
   * with mob spawning on survived 30 minutes but left the dragon at 152 (a circling dragon is rarely in range and a
   * perched one ignores arrows), while head strikes took one from 87 to 0. Its wings throw a nearby bot 40-76 blocks;
   * Feather Falling and Protection make such a fall survivable. Off, the bot keeps clear of the perch.
   */
  perchMelee: z.boolean().default(true),
});
type DragonArgs = z.infer<typeof Args>;

/** Below this many arrows the bot picks up spent ones between shots. */
const ARROWS_LOW = 48;

/** How far from the centre the bot waits and shoots from (the towers stand about 40 out). */
const POST_RADIUS = 20;

/** How far the bot keeps from a perched dragon when it does not melee it. */
const PERCH_KEEP_OFF = 16;

/** How long the dragon must hold its height on the fountain before the bot moves in. */
const SEATED_MS = 1000;

/** Damage in one perch after which the bot gets clear of the dragon's take-off, and how far clear. */
const PERCH_DAMAGE = 40;
/** Between swings at the perched dragon: just over its 10-tick hurt window (a full sword swing is 12.5 ticks). */
const STRIKE_EVERY_MS = 520;
/** Not striking, the bot keeps at least this far from the dragon: inside it, the wing pushes stack up. */
const WING_CLEAR = 12;
/** How long into a perch the bot strikes before keeping clear of the coming take-off. */
const PERCH_STRIKE_MS = 20000;
const TAKEOFF_CLEAR = 12;

/** Crystals are shot from at least TOWER_CLEAR blocks (flat) from their tower, approached to about TOWER_APPROACH. */
const TOWER_CLEAR = 10;
const TOWER_APPROACH = 25;

/** At or below this health the bot eats a golden apple wherever it is in the fight (out of the breath). */
const HEAL_HEALTH = 12;
/** Between golden apples: absorption does not raise health, so the check above held and four went in 4 s. */
const APPLE_COOLDOWN_MS = 12000;

/** The nearest breath cloud the bot is within (its radius plus `margin`) of, or null. */
function nearestCloud(bot: Bot, margin: number): any | null {
  const me = bot.entity.position;
  let best: any = null;
  let bestD = Infinity;
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (e?.name !== 'area_effect_cloud' || !e.position) continue;
    const r = typeof e.metadata?.[8] === 'number' ? e.metadata[8] : 3;
    const d = Math.hypot(e.position.x - me.x, e.position.z - me.z);
    if (d <= r + margin && Math.abs(e.position.y - me.y) <= 4 && d < bestD) {
      best = e;
      bestD = d;
    }
  }
  return best;
}

/** At or below this health the bot backs off a perched dragon and heals. */
const RETREAT_HEALTH = 10;

/** The dragon's health from its metadata (living entities keep it at index 9), or null when not known. */
export function dragonHealth(dragon: any): number | null {
  const h = dragon?.metadata?.[9];
  return typeof h === 'number' ? Math.round(h) : null;
}

/**
 * Where to stand to strike a perched dragon: PERCH_STAND blocks from its centre, on the bot's side, and the farthest
 * from its centre a swing still lands. The server takes a hit up to 6 blocks from the struck part's box; the body's box
 * reaches about 2.5 blocks out. Live swings landed from 4.3 to 6.4 blocks off its centre and never from 7.1 (the bot
 * stands lower than the dragon on the portal), and an unhurt dragon's head bites about twice a second: so 4.5 to stand,
 * 6.5 to swing.
 */
const PERCH_STAND = 4.5;
/** The head part's distance from the dragon's centre, and how far beside it the bot stands to hit it. */
const HEAD_OUT = 6.5;
const HEAD_SIDE = 2.5;
const STRIKE_REACH = 6.5;
export function perchApproach(dragon: { x: number; y: number; z: number }, me: { x: number; z: number }): { x: number; z: number } {
  const dx = me.x - dragon.x;
  const dz = me.z - dragon.z;
  const n = Math.hypot(dx, dz) || 1;
  return { x: dragon.x + (dx / n) * PERCH_STAND, z: dragon.z + (dz / n) * PERCH_STAND };
}

/**
 * Where to strike a perched dragon from, best first: beside its body (its head lies along its body axis, at one end or
 * the other, and bites whoever stands there: the bot lost 16 health in 2 s walking in along it), the side nearer the
 * bot first, then the far side, then the two ends.
 */
/**
 * Where the perched dragon's head is, from its position and mineflayer yaw: the game puts the head part 6.5 blocks
 * out at (sin(rotY), -cos(rotY)) in its own yaw, which mineflayer reports as yaw = pi - rotY, so (sin(yaw), cos(yaw)).
 */
export function dragonHeadAt(dragon: { x: number; y: number; z: number }, yaw: number): { x: number; y: number; z: number } {
  return { x: dragon.x + Math.sin(yaw) * HEAD_OUT, y: dragon.y + 1, z: dragon.z + Math.cos(yaw) * HEAD_OUT };
}

/**
 * Spots beside the perched dragon's head, nearer side first: from there the head part (full damage, unlike the body's
 * quarter, which one surviving crystal heals as fast as it comes off) is in reach, and the bot stays out of the line of
 * the breath it sends straight ahead.
 */
export function headSpots(dragon: { x: number; y: number; z: number }, yaw: number, me: { x: number; z: number }): Array<{ x: number; z: number }> {
  const h = dragonHeadAt(dragon, yaw);
  const px = Math.cos(yaw);
  const pz = -Math.sin(yaw);
  const near = (me.x - h.x) * px + (me.z - h.z) * pz >= 0 ? 1 : -1;
  return [near, -near].map((s) => ({ x: h.x + px * s * HEAD_SIDE, z: h.z + pz * s * HEAD_SIDE }));
}

export function perchSides(dragon: { x: number; z: number }, yaw: number, me: { x: number; z: number }): Array<{ x: number; z: number }> {
  const ax = -Math.sin(yaw);
  const az = -Math.cos(yaw);
  const px = az;
  const pz = -ax;
  const near = (me.x - dragon.x) * px + (me.z - dragon.z) * pz >= 0 ? 1 : -1;
  const at = (dx: number, dz: number) => ({ x: dragon.x + dx * PERCH_STAND, z: dragon.z + dz * PERCH_STAND });
  return [at(px * near, pz * near), at(-px * near, -pz * near), at(ax, az), at(-ax, -az)];
}

/** Sprints straight away from `from` for up to `ms`, stopping at an edge. */
async function retreatFrom(ctx: SkillContext, from: Vec3, ms: number): Promise<void> {
  const bot = ctx.bot;
  const away = bot.entity.position.minus(from);
  const n = Math.hypot(away.x, away.z) || 1;
  if (dropAhead(bot, away.x, away.z)) return;
  await bot.lookAt(bot.entity.position.offset((away.x / n) * 4, 1.6, (away.z / n) * 4), true);
  bot.setControlState('forward', true);
  bot.setControlState('sprint', true);
  const until = Date.now() + ms;
  while (Date.now() < until && !ctx.signal.aborted && !dropAhead(bot, away.x, away.z)) await sleep(100);
  bot.clearControlStates();
}

/** Walks a few blocks straight away from `from` and eats a golden apple (or other food when there is none). */
async function retreatAndHeal(ctx: SkillContext, from: Vec3, evidence: string[]): Promise<void> {
  const bot = ctx.bot;
  const away = bot.entity.position.minus(from);
  const n = Math.hypot(away.x, away.z) || 1;
  if (!dropAhead(bot, away.x, away.z)) {
    await bot.lookAt(bot.entity.position.offset((away.x / n) * 4, 1.6, (away.z / n) * 4), true);
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    const until = Date.now() + 1800;
    while (Date.now() < until && !ctx.signal.aborted && !dropAhead(bot, away.x, away.z)) await sleep(100);
    bot.clearControlStates();
  }
  const DRAGON_FOOD_PRIORITY = [
    'enchanted_golden_apple',
    'golden_apple',
    'golden_carrot',
    'cooked_beef',
    'cooked_porkchop',
    'cooked_mutton',
    'cooked_salmon',
    'cooked_chicken',
    'cooked_rabbit',
    'cooked_cod',
    'baked_potato',
    'bread',
    'pumpkin_pie',
    'mushroom_stew',
    'apple',
  ];
  const food = DRAGON_FOOD_PRIORITY.map((n) => bot.inventory.items().find((i) => i.name === n)).find(Boolean);
  if (food) {
    try {
      await bot.equip(food, 'hand');
      await consumeWithTimeout(bot);
      evidence.push(`backed off the perched dragon at ${bot.health.toFixed(0)} health and ate ${food.name}`);
    } catch {
      // full, or interrupted: go on
    }
  }
}

/** How close to the centre (0, 0) go_to takes the bot from the arrival platform. */
const ISLAND_RANGE = 30;

/** Tries at walking from the arrival platform onto the island before the fight gives up. */
const MAX_ISLAND_TRIES = 4;

/** Other spots around a tower to shoot a stubborn crystal from before leaving it. */
const CRYSTAL_SPOTS = 3;

/** Bow shots at one End crystal before it is left alone (a caged one stops arrows). */
export const MAX_CRYSTAL_SHOTS = 5;

export const BRIDGE_SCAFFOLDS = ['cobblestone', 'end_stone', 'netherrack', 'dirt', 'oak_planks', 'stone'] as const;
const FLUID_OR_AIR = /^(air|cave_air|void_air|water|flowing_water|lava|flowing_lava)$/;

/**
 * True when the dragon sits on the exit fountain. Live perches were within about 2 blocks of the centre; the old 8-block
 * test also took a dragon circling low over the fountain for perched, and a fight spent 30 minutes waiting on those.
 */
export function isDragonPerched(dragonPos: Vec3, centerY = 64): boolean {
  return Math.hypot(dragonPos.x, dragonPos.z) <= 3.5 && dragonPos.y <= centerY + 7;
}

/** Normalized horizontal unit vector pointing from `pos` toward `(0, z=0)`. */
export function bridgeDirectionToOrigin(pos: { x: number; z: number }): Vec3 {
  const dx = -pos.x;
  const dz = -pos.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return new Vec3(-1, 0, 0);
  return new Vec3(dx / len, 0, dz / len);
}

/** First available solid bridging block carried by the bot, or null if none. */
export function pickBridgeScaffold(bot: Bot): string | null {
  const bag = bagCounts(bot);
  return BRIDGE_SCAFFOLDS.find((name) => (bag[name] ?? 0) > 0) ?? null;
}

function isSolidBlock(b: any): boolean {
  return Boolean(b) && b.boundingBox === 'block' && !FLUID_OR_AIR.test(b.name ?? '');
}

/**
 * True when the bot is outside the main End island (`distanceTo(0, 64, 0) > 65`) and at least one
 * intermediate column toward `(0, y, 0)` has air/void underneath instead of solid terrain.
 */
export function needsVoidBridge(bot: Bot): boolean {
  const pos = bot?.entity?.position;
  if (!pos) return false;
  // The void is the End's: the overworld crystal arena once "bridged" off its sky platform and ran out of blocks.
  if (!String((bot as any).game?.dimension ?? 'minecraft:the_end').includes('the_end')) return false;
  if (pos.distanceTo(new Vec3(0, 64, 0)) <= 65) return false;
  if (typeof bot.blockAt !== 'function') return false;

  const dir = bridgeDirectionToOrigin(pos);
  const baseY = Math.floor(pos.y) - 1;
  for (let step = 1; step <= 6; step++) {
    const cx = Math.floor(pos.x + dir.x * step);
    const cz = Math.floor(pos.z + dir.z * step);
    const top = bot.blockAt(new Vec3(cx, baseY, cz));
    if (!top) continue; // unloaded chunk
    let hasSolid = false;
    for (let dy = 0; dy >= -6; dy--) {
      if (isSolidBlock(bot.blockAt(new Vec3(cx, baseY + dy, cz)))) {
        hasSolid = true;
        break;
      }
    }
    if (!hasSolid) return true;
  }
  return false;
}

/** A crystal this close explodes on the bot when broken: never melee one, and back off before shooting it. */
export const CRYSTAL_SAFE_DIST = 6;
/** Farthest crystal shot (shootBowAt's long range). */
const CRYSTAL_BOW_RANGE = 60;

/**
 * How to deal with a crystal at `dist` blocks. Breaking one in melee costs most of the bot's health in the blast, so
 * there is no melee: with a bow, shoot from 6 to 60 blocks (back off when closer); without one, it cannot be done.
 */
export function crystalEngageMode(dist: number, hasBow: boolean): 'bow' | 'retreat' | 'approach' | 'need_bow' {
  if (!hasBow) return 'need_bow';
  if (dist < CRYSTAL_SAFE_DIST) return 'retreat';
  if (dist <= CRYSTAL_BOW_RANGE) return 'bow';
  return 'approach';
}

/** True when iron bars stand right around the crystal (the caged towers): arrows do not get through. */
export function crystalCaged(blockAt: (p: Vec3) => any, crystal: Vec3): boolean {
  const c = crystal.floored();
  return [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)].some((o) => blockAt(c.plus(o))?.name === 'iron_bars');
}

/** The order to clear crystals in: open ones before caged ones, nearest first within each. */
export function crystalPlan<T extends { position: Vec3 }>(crystals: T[], botPos: Vec3, caged: (c: T) => boolean): T[] {
  return [...crystals].sort((a, b) => Number(caged(a)) - Number(caged(b)) || a.position.distanceTo(botPos) - b.position.distanceTo(botPos));
}

/** Lists `iron_bars` blocks forming a crystal's cage, sorted nearest to `fromPos` first. */
export function findCrystalCageBars(blockAt: (p: Vec3) => any, crystal: Vec3, fromPos?: Vec3): Vec3[] {
  const c = crystal.floored();
  const out: Vec3[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = 0; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const p = c.offset(dx, dy, dz);
        if (blockAt(p)?.name === 'iron_bars') out.push(p);
      }
    }
  }
  if (fromPos) out.sort((a, b) => a.distanceTo(fromPos) - b.distanceTo(fromPos));
  return out;
}

/** Picks a solid standable floor cell 3-5 blocks beside a caged crystal tower with clear headroom above. */
export function pickPillarBaseForTower(
  blockAt: (p: Vec3) => any,
  crystalPos: Vec3,
  botPos: Vec3,
): { x: number; y: number; z: number } | null {
  const cx = Math.floor(crystalPos.x);
  const cz = Math.floor(crystalPos.z);
  const baseY = Math.floor(botPos.y);
  let best: { x: number; y: number; z: number; score: number } | null = null;
  for (const r of [3, 4, 5]) {
    for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r], [r - 1, r - 1], [-(r - 1), r - 1], [r - 1, -(r - 1)], [-(r - 1), -(r - 1)]]) {
      const tx = cx + dx;
      const tz = cz + dz;
      for (let dy = -3; dy <= 3; dy++) {
        const y = baseY + dy;
        const floor = blockAt(new Vec3(tx, y - 1, tz));
        const feet = blockAt(new Vec3(tx, y, tz));
        const head = blockAt(new Vec3(tx, y + 1, tz));
        if (!floor || floor.boundingBox !== 'block' || floor.name === 'obsidian') continue;
        if (!feet || !FLUID_OR_AIR.test(feet.name ?? '') || !head || !FLUID_OR_AIR.test(head.name ?? '')) continue;
        let clearUp = true;
        for (let cy = y + 2; cy <= Math.min(Math.floor(crystalPos.y), y + 48); cy++) {
          const b = blockAt(new Vec3(tx, cy, tz));
          if (b && b.boundingBox === 'block') {
            clearUp = false;
            break;
          }
        }
        if (!clearUp) continue;
        const distFromBot = Math.hypot(tx + 0.5 - botPos.x, tz + 0.5 - botPos.z);
        const distFromCrystal = Math.hypot(tx - cx, tz - cz);
        const score = Math.abs(distFromCrystal - 3) * 4 + distFromBot * 0.25 + Math.abs(dy) * 0.5;
        if (!best || score < best.score) best = { x: tx, y, z: tz, score };
        break;
      }
    }
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null;
}

/** True when all uncaged crystals are cleared and we should climb/break a caged crystal. */
export function shouldAssaultCagedCrystal(
  hasOpenCrystals: boolean,
  isCaged: boolean,
  scaffoldCount: number,
  hasPickaxe: boolean,
): boolean {
  return !hasOpenCrystals && isCaged && scaffoldCount >= 24 && hasPickaxe;
}

/** Counts total solid scaffold blocks available for pillaring/bridging/shielding. */
function totalScaffoldCount(bot: Bot): number {
  const bag = bagCounts(bot);
  return BRIDGE_SCAFFOLDS.reduce((sum, name) => sum + (bag[name] ?? 0), 0);
}

/**
 * Assaults a caged End crystal: walks beside the obsidian tower, places safety water at the base (when carried),
 * pillars up alongside the tower, breaks 1-2 iron bars, places a blast-shield block in front of feet, triggers
 * the crystal, and descends cleanly.
 */
async function breakCagedCrystal(
  ctx: SkillContext,
  crystal: any,
  evidence: string[],
): Promise<boolean> {
  const bot = ctx.bot;
  const blockAt = (p: Vec3) => bot.blockAt(p);
  const cPos: Vec3 = crystal.position;
  const base = pickPillarBaseForTower(blockAt, cPos, bot.entity.position);
  if (!base) {
    evidence.push(`no safe pillar base found beside caged crystal at ${cPos.floored()}`);
    return false;
  }

  ctx.log(`[fight_dragon] caged crystal at ${cPos.floored()}: approaching pillar base ${base.x},${base.y},${base.z}`);
  await travel(ctx, base.x + 0.5, base.y, base.z + 0.5, 2, 12000);
  if (ctx.signal.aborted || isCrystalGone(bot, crystal)) return isCrystalGone(bot, crystal);

  // Place a water pool beside the pillar base if holding a water bucket so a descent or fling lands safely.
  const waterItem = bot.inventory.items().find((i) => i.name === 'water_bucket');
  if (waterItem && !String((bot as any).game?.dimension ?? '').includes('nether')) {
    try {
      await bot.equip(waterItem, 'hand');
      await bot.look(bot.entity.yaw, -Math.PI / 2, true);
      bot.activateItem();
      await sleep(250);
    } catch {
      // proceed carefully with fall_guard backup
    }
  }

  const targetY = Math.floor(cPos.y) + 1;
  const maxSteps = Math.min(55, Math.max(4, targetY - Math.floor(bot.entity.position.y) + 4));
  let placed = 0;
  for (let step = 0; step < maxSteps && !ctx.signal.aborted && !isCrystalGone(bot, crystal); step++) {
    if (body.reflexActive) {
      await sleep(150);
      step--;
      continue;
    }
    if (bot.entity.position.y >= targetY - 1) break;
    const scaffold = pickBridgeScaffold(bot);
    if (!scaffold) {
      evidence.push(`ran out of scaffold blocks while pillaring to caged crystal at ${cPos.floored()}`);
      return false;
    }
    const feet = bot.entity.position.floored();
    const below = bot.blockAt(feet.offset(0, -1, 0));
    if (!below || below.boundingBox !== 'block') break;
    await equipItem(bot, scaffold, 'hand');
    bot.setControlState('jump', true);
    const jumpUntil = Date.now() + 320;
    while (Date.now() < jumpUntil && bot.entity.position.y < feet.y + 1.02 && !ctx.signal.aborted) {
      await sleep(20);
    }
    try {
      await placeBlockWithTimeout(bot, below, new Vec3(0, 1, 0), 1500);
      placed++;
    } catch {
      // retry next iteration if jump timing missed
    } finally {
      bot.setControlState('jump', false);
    }
    await sleep(60);
  }
  ctx.log(`[fight_dragon] pillared ${placed} block(s) beside caged crystal at ${cPos.floored()} (y=${bot.entity.position.y.toFixed(1)})`);

  // Break 1-2 iron bars facing us.
  const bars = findCrystalCageBars(blockAt, cPos, bot.entity.position).slice(0, 2);
  for (const barPos of bars) {
    if (ctx.signal.aborted || isCrystalGone(bot, crystal)) break;
    const barBlock = bot.blockAt(barPos);
    if (!barBlock || barBlock.name !== 'iron_bars') continue;
    try {
      await equipFastest(bot, barBlock);
      await bot.lookAt(barPos.offset(0.5, 0.5, 0.5), true);
      await digWithTimeout(bot, barBlock, true, 5000);
    } catch (err) {
      ctx.log(`[fight_dragon] iron_bars break warning at ${barPos}: ${(err as Error).message}`);
    }
  }

  // Place a solid blast-shield block right between our feet and the crystal to absorb explosion damage.
  const shieldScaffold = pickBridgeScaffold(bot);
  if (shieldScaffold) {
    const meF = bot.entity.position.floored();
    const dx = Math.sign(Math.floor(cPos.x) - meF.x);
    const dz = Math.sign(Math.floor(cPos.z) - meF.z);
    const stepX = Math.abs(cPos.x - bot.entity.position.x) >= Math.abs(cPos.z - bot.entity.position.z) ? dx : 0;
    const stepZ = stepX === 0 ? dz : 0;
    const shieldCell = meF.offset(stepX, 0, stepZ);
    const anchor = bot.blockAt(shieldCell.offset(0, -1, 0));
    const existing = bot.blockAt(shieldCell);
    if (anchor && anchor.boundingBox === 'block' && existing && FLUID_OR_AIR.test(existing.name ?? '')) {
      try {
        await equipItem(bot, shieldScaffold, 'hand');
        await placeBlockWithTimeout(bot, anchor, new Vec3(0, 1, 0), 1500);
      } catch {
        // non-fatal; trigger crystal cautiously
      }
    }
  }

  // Trigger the crystal (prefer bow shot, else melee swing when bar is open).
  if (!isCrystalGone(bot, crystal)) {
    if (hasBowAndArrows(bot) && !(await equipItem(bot, 'bow', 'hand'))) {
      await shootBowAt(bot, crystal, 700, { longRange: false, stopIf: () => body.reflexActive, aimFrac: 0.9 });
      await sleep(500);
    }
    if (!isCrystalGone(bot, crystal) && crystal.position.distanceTo(bot.entity.position) <= 5.5) {
      await bestWeaponInHand(bot);
      await bot.lookAt(crystal.position, true).catch(() => undefined);
      try { bot.attack(crystal); } catch { /* gone */ }
      await sleep(400);
    }
  }

  const gone = isCrystalGone(bot, crystal);
  if (gone) {
    evidence.push(`broke caged end_crystal at ${cPos.floored()} after pillaring ${placed} block(s)`);
    ctx.log(`[fight_dragon] broke caged crystal at ${cPos.floored()}`);
  } else {
    evidence.push(`caged end_crystal assault incomplete at ${cPos.floored()} after pillaring ${placed} block(s)`);
  }
  return gone;
}

/** The exit portal's blocks stand in the bedrock fountain at 0, 0 once the dragon is dead: that, and only that, is the win. */
export function portalAtFountain(portalBlocks: Array<{ x: number; z: number }>): boolean {
  return portalBlocks.some((p) => Math.hypot(p.x + 0.5, p.z + 0.5) <= 3);
}

/** The top of the bedrock fountain at 0, 0, or null when that column is not loaded. */
export function fountainTopY(blockAt: (p: Vec3) => any): number | null {
  for (let y = 100; y >= 0; y--) {
    const b = blockAt(new Vec3(0, y, 0));
    if (b === null || b === undefined) continue;
    if (b.name === 'bedrock') return y;
  }
  return null;
}

/**
 * What to hit when the dragon perches. A hit on the main entity counts as a body hit, which the game cuts to about a
 * quarter (damage / 4 + 1). The head takes full damage: it is a part entity the server never announces, numbered
 * right after the dragon (parts are id + 1 .. id + 8, head first), and it accepts a hit when within reach. Swings
 * alternate head and body, so a head out of reach still leaves every other swing landing on the body.
 */
export function dragonMeleeTarget(dragon: any, swing = 0, head?: { x: number; y: number; z: number }): any {
  if (swing % 2 === 1 || typeof dragon?.id !== 'number') return dragon;
  const position = head && dragon.position?.constructor ? new dragon.position.constructor(head.x, head.y, head.z) : dragon.position;
  return { id: dragon.id + 1, name: 'ender_dragon_head', position, height: 1, isValid: dragon.isValid };
}

function isCrystalGone(bot: Bot, crystal: any): boolean {
  return (crystal as any).isValid === false || !bot.entities?.[crystal.id];
}

function findEntity(bot: Bot, name: string, maxDist = 128): any | null {
  const me = bot.entity?.position;
  if (!me) return null;
  let best: any = null;
  let bestD = maxDist;
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || !e.position || (e as any).isValid === false || e.name !== name) continue;
    const d = e.position.distanceTo(me);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

function nearestBreathCloud(bot: Bot): any | null {
  return findEntity(bot, 'area_effect_cloud', 5);
}

/** Places one scaffold block ahead toward `(0, y, 0)` and sneak-walks onto it safely. */
async function bridgeStepTowardOrigin(ctx: SkillContext, scaffold: string): Promise<boolean> {
  const bot = ctx.bot;
  const pos = bot.entity.position;
  const floorY = Math.floor(pos.y) - 1;
  const cx = Math.floor(pos.x);
  const cz = Math.floor(pos.z);

  const stepX = Math.abs(pos.x) >= Math.abs(pos.z) ? (pos.x >= 0 ? -1 : 1) : 0;
  const stepZ = stepX === 0 ? (pos.z >= 0 ? -1 : 1) : 0;
  const nx = cx + stepX;
  const nz = cz + stepZ;

  // If the island cliff meets us at body level, stop bridging so travel can climb.
  if (isSolidBlock(bot.blockAt(new Vec3(nx, floorY + 1, nz)))) {
    return false;
  }

  const targetCell = bot.blockAt(new Vec3(nx, floorY, nz));
  if (!isSolidBlock(targetCell)) {
    const res = await runSkill(placeSkill, ctx, { item: scaffold, x: nx, y: floorY, z: nz });
    if (res.status !== 'done' && !isSolidBlock(bot.blockAt(new Vec3(nx, floorY, nz)))) {
      return false;
    }
  }

  if (
    isSolidBlock(bot.blockAt(new Vec3(nx, floorY, nz))) &&
    !isSolidBlock(bot.blockAt(new Vec3(nx, floorY + 1, nz))) &&
    !isSolidBlock(bot.blockAt(new Vec3(nx, floorY + 2, nz)))
  ) {
    const dest = new Vec3(nx + 0.5, floorY + 1, nz + 0.5);
    await bot.lookAt(dest.offset(0, 1.6, 0), true);
    bot.setControlState('sneak', true);
    bot.setControlState('forward', true);
    const until = Date.now() + 900;
    while (Date.now() < until && !ctx.signal.aborted) {
      if (Math.hypot(bot.entity.position.x - dest.x, bot.entity.position.z - dest.z) <= 0.45) break;
      await sleep(50);
    }
    bot.clearControlStates();
    return true;
  }
  return false;
}

function evaluate(bot: Bot, args: DragonArgs): Precondition {
  if (!args.crystalsOnly && bot.game?.dimension && !String(bot.game.dimension).includes('the_end')) {
    return { ok: false, cause: 'unreachable', message: `Must be in the_end to fight the dragon (currently in ${bot.game.dimension}).`, fix: 'enter the End portal first' };
  }
  if (needsVoidBridge(bot) && !pickBridgeScaffold(bot)) {
    return { ok: false, cause: 'missing_item', message: 'Separated from the End island by void and carrying no scaffold blocks to bridge.', fix: 'obtain cobblestone or other solid scaffold blocks' };
  }
  return { ok: true };
}

export const fightDragonSkill: SkillDefinition<DragonArgs> = {
  name: 'fight_dragon',
  summary: 'fight_dragon {timeoutSec?=360, crystalsOnly?=false}: bridge End void if needed, break End crystals, evade dragon breath clouds, and kill the Ender Dragon until it dies.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];
    const deadline = Date.now() + args.timeoutSec * 1000;
    let crystalsBroken = 0;
    let swings = 0;
    let lastApple = 0;
    /** The dragon's health at the last swing, and swings in a row that did not lower it. */
    let lastStrikeHealth: number | null = null;
    let dryStrikes = 0;
    /** The dragon's health when its current perch began (null while it flies). */
    let perchStartHealth: number | null = null;
    /** The dragon's height on the last pass, to tell a take-off. */
    let lastDragonY: number | null = null;
    /** When the current perch began. */
    let perchStartedAt: number | null = null;
    /** The perched dragon's height and since when it has held it, to tell it has sat down. */
    let seatY: number | null = null;
    let seatSince = 0;
    // Shots at each crystal that did not break it. A caged crystal (iron bars) stops arrows: after MAX_CRYSTAL_SHOTS
    // it is left standing, since the dragon dies without it, at worst healing a little near that tower.
    const crystalShots = new Map<number, number>();
    const skipped = new Set<number>();
    let bridged = false;
    let fountainY: number | null = null;
    const portalId = (bot.registry as any).blocksByName?.end_portal?.id;
    const portalOpen = () => portalId !== undefined && portalAtFountain((bot.findBlocks?.({ matching: portalId, maxDistance: 96, count: 32 }) ?? []) as Vec3[]);
    // What the fight is doing, at most once per 5 s for the same thing, so a live run can be read afterwards.
    const lastNote = new Map<string, number>();
    let lastNoted = 'nothing yet';
    const note = (key: string, text: string) => {
      lastNoted = text;
      if (Date.now() - (lastNote.get(key) ?? 0) < 5000) return;
      lastNote.set(key, Date.now());
      ctx.log(`[fight_dragon] ${text}`);
    };
    const inEnd = String((bot as any).game?.dimension ?? '').includes('the_end');
    // From the arrival platform, the island is across the void: go_to bridges and walks it (phase8_end_walk), which
    // the plain travel below cannot. The first live run stood on the platform for 15 minutes without it.
    let islandTries = 0;
    /** The waiting post: POST_RADIUS out from the centre on the bot's side, between the fountain and the towers. */
    /**
     * Arrows run low: walk over the ones lying stuck in the ground near the post (a bow-only fight ran out with the
     * dragon at 75), while the dragon is not close. Returns true when it went for one.
     */
    const collectArrows = async (): Promise<boolean> => {
      if ((bagCounts(bot).arrow ?? 0) >= ARROWS_LOW) return false;
      const me = bot.entity.position;
      const dragon = findEntity(bot, 'ender_dragon', 256);
      if (dragon && dragon.position.distanceTo(me) < 30) return false;
      const lying = (Object.values(bot.entities ?? {}) as any[])
        .filter((e) => e?.name === 'arrow' && e.position && e.position.distanceTo(me) < 24 && Math.hypot(e.velocity?.x ?? 0, e.velocity?.y ?? 0, e.velocity?.z ?? 0) < 0.01 && Math.hypot(e.position.x, e.position.z) > 8)
        .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
      if (!lying.length) return false;
      note('arrows', `${bagCounts(bot).arrow ?? 0} arrows left: picking up the ones lying around`);
      await travel(ctx, lying[0].position.x, Math.floor(lying[0].position.y), lying[0].position.z, 1, 5000);
      return true;
    };
    const toPost = async () => {
      if (await collectArrows()) return;
      const p = bot.entity.position;
      const n = Math.hypot(p.x, p.z);
      if (Math.abs(n - POST_RADIUS) <= 4) {
        await sleep(400);
        return;
      }
      const ux = n > 0.5 ? p.x / n : 1;
      const uz = n > 0.5 ? p.z / n : 0;
      await travel(ctx, ux * POST_RADIUS, Math.round(p.y), uz * POST_RADIUS, 3, 6000);
    };
    const offIsland = () => inEnd && Math.hypot(bot.entity.position.x, bot.entity.position.z) > ISLAND_RANGE + 10;
    const toIsland = async () => {
      islandTries++;
      const r = await runSkill(goToSkill, ctx, { x: 0, y: 64, z: 0, range: ISLAND_RANGE });
      evidence.push(`go_to the island: ${r.status}: ${r.message}`);
      ctx.log(`[fight_dragon] go_to the island: ${r.status}: ${r.message} | ${(r.evidence ?? []).join('; ')}`);
      return r.status === 'done';
    };
    if (inEnd && !args.crystalsOnly && Math.hypot(bot.entity.position.x, bot.entity.position.z) > ISLAND_RANGE + 10) await toIsland();

    // The win is watched apart from the loop below: the first kill (seed 20261109) earned the advancement while the loop
    // sat in some await and never got back to its portal check, so the run would have timed out unfinished.
    let finished = false;
    let lastLoopAt = Date.now();
    let stuckLogged = false;
    const victory = new Promise<SkillOutcome>((resolve) => {
      let sawZero = false;
      let goneSince: number | null = null;
      const timer = setInterval(() => {
        if (finished || ctx.signal.aborted) {
          clearInterval(timer);
          return;
        }
        // A loop stuck in an await would never reach its own deadline check: time out from here too.
        if (Date.now() > deadline + 5000) {
          clearInterval(timer);
          evidence.push(`crystals broken: ${crystalsBroken}`);
          resolve({ status: 'partial', cause: 'no_progress', message: `Dragon fight timed out after ${args.timeoutSec} s.`, evidence });
          return;
        }
        if (!stuckLogged && Date.now() - lastLoopAt > 30000) {
          stuckLogged = true;
          ctx.log(`[fight_dragon] the fight loop has not come round for 30 s; last thing it noted: ${lastNoted}; reflex holding the body: ${body.reflexActive}`);
        }
        const dragon = findEntity(bot, 'ender_dragon', 256);
        if (dragon && dragonHealth(dragon) === 0) sawZero = true;
        if (!dragon && sawZero) goneSince ??= Date.now();
        const portal = portalOpen();
        if (portal || (goneSince !== null && Date.now() - goneSince > 15000)) {
          clearInterval(timer);
          evidence.push(`crystals broken: ${crystalsBroken}; ${portal ? 'exit portal lit at the fountain' : 'the dragon reached 0 health and was gone'}`);
          resolve({ status: 'done', message: `The Ender Dragon is dead: ${portal ? 'the exit portal is open' : 'it reached 0 health and is gone'} (broke ${crystalsBroken} crystal(s)).`, evidence });
        }
      }, 2000);
    });
    const fightLoop = async (): Promise<SkillOutcome> => {
    while (!finished && Date.now() < deadline && !ctx.signal.aborted) {
      lastLoopAt = Date.now();
      // Died (respawned in the overworld) or otherwise out of the End: the fight is over, and lost.
      if (inEnd && !String((bot as any).game?.dimension ?? '').includes('the_end')) {
        evidence.push(`crystals broken: ${crystalsBroken}`);
        return { status: 'failed', cause: 'unknown', message: `Left the End mid-fight (died or was sent back) after breaking ${crystalsBroken} crystal(s).`, evidence };
      }
      // A reflex holds the body (a water clutch mid-fall, a step out of breath): looking or moving now would undo it.
      if (body.reflexActive) {
        await sleep(100);
        continue;
      }
      // Low and out of the breath: eat a golden apple now (absorption, regeneration), at any point in the fight. Four
      // went unused in a fight that died at 1.5 health.
      if (bot.health <= HEAL_HEALTH && !nearestCloud(bot, 1) && Date.now() - lastApple > APPLE_COOLDOWN_MS) {
        const apple = bot.inventory.items().find((i) => i.name === 'enchanted_golden_apple' || i.name === 'golden_apple');
        if (apple) {
          try {
            await bot.equip(apple, 'hand');
            await consumeWithTimeout(bot);
            lastApple = Date.now();
            evidence.push(`ate ${apple.name} at ${bot.health.toFixed(0)} health`);
            ctx.log(`[fight_dragon] ate ${apple.name}`);
          } catch {
            // interrupted: try again next pass
          }
          continue;
        }
      }
      // 1. Dodge dragon breath clouds immediately.
      const breath = nearestBreathCloud(bot);
      if (breath) {
        const away = bot.entity.position.minus(breath.position);
        if (!dropAhead(bot, away.x, away.z)) {
          await bot.lookAt(bot.entity.position.plus(new Vec3(away.x, 0, away.z).normalize().scaled(4)).offset(0, 1.6, 0), true);
          bot.setControlState('forward', true);
          bot.setControlState('sprint', true);
          await sleep(400);
          bot.clearControlStates();
          continue;
        }
      }

      // 2. Break the remaining End crystals (open ones first, nearest first), or handle caged ones after open ones are gone.
      const me = bot.entity.position;
      const crystals = Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'end_crystal' && e.position && e.isValid !== false && e.position.distanceTo(me) <= 128 && !skipped.has(e.id));
      const isCagedFn = (c: any) => crystalCaged((p) => bot.blockAt(p), c.position);
      const orderedCrystals = crystalPlan(crystals as any[], me, isCagedFn);
      const crystal: any = orderedCrystals[0] ?? null;
      if (crystal) {
        const hasOpenCrystals = orderedCrystals.some((c: any) => !isCagedFn(c));
        const targetCaged = isCagedFn(crystal);
        const hasPickaxe = bot.inventory.items().some((i) => /_pickaxe$/.test(i.name));
        if (shouldAssaultCagedCrystal(hasOpenCrystals, targetCaged, totalScaffoldCount(bot), hasPickaxe)) {
          note(`caged_${crystal.id}`, `assaulting caged crystal at ${crystal.position.floored()}`);
          const broke = await breakCagedCrystal(ctx, crystal, evidence);
          if (broke) {
            crystalsBroken++;
          } else {
            skipped.add(crystal.id);
          }
          continue;
        }
        const d = crystal.position.distanceTo(bot.entity.position);
        const mode = crystalEngageMode(d, hasBowAndArrows(bot));
        if (mode === 'need_bow') {
          return { status: 'failed', cause: 'missing_item', message: `${crystals.length} End crystal(s) left and no bow and arrows: breaking one in melee would blow up on the bot.`, fix: 'get a bow and arrows', evidence };
        }
        if (mode === 'retreat') {
          const away = bot.entity.position.minus(crystal.position);
          if (!dropAhead(bot, away.x, away.z)) {
            await bot.lookAt(bot.entity.position.plus(new Vec3(away.x, 0, away.z).normalize().scaled(4)).offset(0, 1.6, 0), true);
            bot.setControlState('forward', true);
            await sleep(400);
            bot.clearControlStates();
          }
          continue;
        }
        note(`crystal_${crystal.id}`, `crystal at ${crystal.position.floored()}, ${d.toFixed(0)} blocks: ${mode}`);
        // Not from the foot of its tower: there a sidestep from a fireball runs into the tower (a fight died so), and the
        // shot is at its steepest. Back off to TOWER_CLEAR first.
        const flatToCrystal = Math.hypot(crystal.position.x - bot.entity.position.x, crystal.position.z - bot.entity.position.z);
        if (mode === 'bow' && flatToCrystal < TOWER_CLEAR) {
          note(`tower_${crystal.id}`, `too close under the tower at ${crystal.position.floored()}: backing off`);
          await retreatFrom(ctx, crystal.position, 1500);
          // Backed off at all? Then look again; hemmed in, shoot from here.
          if (Math.hypot(crystal.position.x - bot.entity.position.x, crystal.position.z - bot.entity.position.z) > flatToCrystal + 1) continue;
        }
        if (mode === 'bow') {
          if (!(await equipItem(bot, 'bow', 'hand'))) {
            // After a first round of misses (the tower's edge in the way), lob the arrows so they come down onto it.
            if (await shootBowAt(bot, crystal, 1100, { longRange: true, stopIf: () => body.reflexActive, aimFrac: 0.9, lob: (crystalShots.get(crystal.id) ?? 0) >= MAX_CRYSTAL_SHOTS })) {
              for (let i = 0; i < 8 && !isCrystalGone(bot, crystal) && !ctx.signal.aborted; i++) {
                await sleep(100);
              }
              if (isCrystalGone(bot, crystal)) {
                crystalsBroken++;
                evidence.push(`destroyed end_crystal with bow at ${crystal.position.floored()}`);
              } else {
                const shots = (crystalShots.get(crystal.id) ?? 0) + 1;
                crystalShots.set(crystal.id, shots);
                // Arrows from close under a tower clip its top edge: after the first misses, step back for a flatter
                // line (40 blocks out, toward the centre) before giving up (half the live fight's crystals were left).
                if (shots === MAX_CRYSTAL_SHOTS) {
                  evidence.push(`${shots} flat shots missed the end_crystal at ${crystal.position.floored()}: lobbing the next ones`);
                } else if (shots >= 2 * MAX_CRYSTAL_SHOTS && shots % MAX_CRYSTAL_SHOTS === 0 && shots < (2 + CRYSTAL_SPOTS) * MAX_CRYSTAL_SHOTS) {
                  // From one spot the tower or its cage is in the way: try the others around it, 25 blocks out at quarter
                  // turns. A crystal that survives keeps healing the dragon whenever it flies near (a fight spent 30 minutes
                  // with the dragon at 200 for one left standing).
                  const c = crystal.position;
                  const k = shots / MAX_CRYSTAL_SHOTS - 1;
                  const base = Math.atan2(-c.z, -c.x);
                  const a = base + (k * Math.PI) / 2;
                  const spot = { x: c.x + Math.cos(a) * 25, z: c.z + Math.sin(a) * 25 };
                  evidence.push(`${shots} shots missed the end_crystal at ${c.floored()}: trying from ${Math.round(spot.x)} ${Math.round(spot.z)}`);
                  await travel(ctx, spot.x, Math.floor(bot.entity.position.y), spot.z, 4, 8000);
                } else if (shots >= (2 + CRYSTAL_SPOTS) * MAX_CRYSTAL_SHOTS) {
                  skipped.add(crystal.id);
                  evidence.push(`left the end_crystal at ${crystal.position.floored()} after ${shots} shots did not break it${crystalCaged((p) => bot.blockAt(p), crystal.position) ? ' (caged)' : ''}`);
                }
              }
            }
            continue;
          }
        }
      }

      if (needsVoidBridge(bot)) {
        const scaffold = pickBridgeScaffold(bot);
        if (!scaffold) {
          return { status: 'failed', cause: 'missing_item', message: 'Ran out of scaffold blocks while bridging the End void.', fix: 'bring more solid blocks', evidence };
        }
        if (await bridgeStepTowardOrigin(ctx, scaffold)) {
          if (!bridged) {
            bridged = true;
            evidence.push(`bridged End void toward (0, 0) using ${scaffold}`);
          }
          continue;
        }
      }

      if (crystal) {
        if (hasBowAndArrows(bot)) {
          // Off the island the pathfinder cannot plan across the void to a tower: get onto the island first.
          if (offIsland() && !args.crystalsOnly) {
            if (islandTries >= MAX_ISLAND_TRIES) {
              return { status: 'failed', cause: 'unreachable', message: `Could not get from the platform onto the island in ${islandTries} tries.`, fix: 'bring more blocks to bridge with, or go_to 0 64 0 first', evidence };
            }
            await toIsland();
            continue;
          }
          // Never walk into breath: the eighth live fight was stepped out of a cloud, walked straight back into it to
          // get at the next tower, and died there. Keep off while one is near and shoot from where the bot stands.
          const near = nearestCloud(bot, 4);
          if (near) {
            note('cloud_near', 'dragon breath nearby: keeping off it');
            await retreatFrom(ctx, near.position, 1000);
            continue;
          }
          // Toward it only as far as a good bow position, TOWER_APPROACH blocks out from its tower.
          const away = Math.hypot(bot.entity.position.x - crystal.position.x, bot.entity.position.z - crystal.position.z) || 1;
          const k = Math.min(1, TOWER_APPROACH / away);
          await travel(ctx, crystal.position.x + (bot.entity.position.x - crystal.position.x) * k, Math.round(bot.entity.position.y), crystal.position.z + (bot.entity.position.z - crystal.position.z) * k, 4, 8000);
          continue;
        }
        if (crystal.position.y - bot.entity.position.y <= 5) {
          await travel(ctx, crystal.position.x, crystal.position.y, crystal.position.z, 3);
          continue;
        }
      }

      if (!crystal && args.crystalsOnly) {
        await sleep(250);
        if (!findEntity(bot, 'end_crystal', 128)) {
          evidence.push(`crystals broken: ${crystalsBroken}`);
          return { status: 'done', message: `Cleared ${crystalsBroken} End crystal(s).`, evidence };
        }
        if (skipped.size) {
          evidence.push(`crystals broken: ${crystalsBroken}; ${skipped.size} left standing`);
          return { status: 'partial', cause: 'no_progress', message: `Broke ${crystalsBroken} End crystal(s); ${skipped.size} could not be hit.`, evidence };
        }
      }

      // 3. Engage the Ender Dragon. Done only when the exit portal stands in the fountain: a dragon out of sight may
      // just be circling beyond tracking range.
      if (portalOpen()) {
        evidence.push(`crystals broken: ${crystalsBroken}; exit portal lit at the fountain`);
        return { status: 'done', message: `The Ender Dragon is dead: the exit portal is open (broke ${crystalsBroken} crystal(s)).`, evidence };
      }
      if (fountainY === null) fountainY = fountainTopY((p) => bot.blockAt(p));
      const dragon = findEntity(bot, 'ender_dragon', 128);
      if (!dragon) {
        if (Math.hypot(bot.entity.position.x, bot.entity.position.z) > 24 && !needsVoidBridge(bot)) {
          const seen = [...new Set(Object.values(bot.entities ?? {}).map((e: any) => e?.name).filter(Boolean))].join(', ');
          note('no_dragon', `no dragon in sight (entities seen: ${seen}): going to the centre`);
          if (offIsland()) {
            if (islandTries >= MAX_ISLAND_TRIES) {
              return { status: 'failed', cause: 'unreachable', message: `No dragon in sight and could not get onto the island in ${islandTries} tries.`, fix: 'go_to 0 64 0 first', evidence };
            }
            await toIsland();
          }
          else await toPost();
          continue;
        }
        await toPost();
        continue;
      }
      // Off the fountain whenever the dragon is about: it lands there, on whoever stands on it (a fight shooting from
      // the fountain was killed by it coming down to perch).
      const flatFromCentre = Math.hypot(bot.entity.position.x, bot.entity.position.z);
      if (!args.perchMelee && flatFromCentre < POST_RADIUS - 6 && !nearestCloud(bot, 2)) {
        note('off_fountain', 'too near the fountain, where the dragon lands: moving out');
        await toPost();
        continue;
      }
      if (!isDragonPerched(dragon.position, fountainY ?? 64)) {
        perchStartHealth = null;
        perchStartedAt = null;
        seatY = null;
        // Just lifted off and still close: keep clear of its wings while it climbs.
        if (lastDragonY !== null && dragon.position.y - lastDragonY > 0.25 && dragon.position.distanceTo(bot.entity.position) < TAKEOFF_CLEAR) {
          note('takeoff', 'the dragon is climbing close by: getting clear');
          lastDragonY = dragon.position.y;
          await retreatFrom(ctx, dragon.position, 1500);
          continue;
        }
        lastDragonY = dragon.position.y;
      }
      if (isDragonPerched(dragon.position, fountainY ?? 64)) {
        const d = dragon.position.distanceTo(bot.entity.position);
        note('perched', `dragon perched at ${dragon.position.floored()}, ${d.toFixed(1)} blocks away; dragon health ${dragonHealth(dragon) ?? '?'}, bot health ${bot.health.toFixed(0)}`);
        // A perched dragon takes off after about 50 damage, and whoever stands in its wings goes up with it: three live
        // fights were carried 40-65 blocks up and fell. Once it has taken PERCH_DAMAGE since landing, or starts to rise,
        // get clear and let it go.
        if (!args.perchMelee) {
          if (d < PERCH_KEEP_OFF) {
            note('perch_off', 'the dragon is perched: keeping clear until it flies again');
            await retreatFrom(ctx, dragon.position, 1200);
          } else await sleep(300);
          continue;
        }
        const hp = dragonHealth(dragon);
        if (perchStartHealth === null && hp !== null) perchStartHealth = hp;
        perchStartedAt ??= Date.now();
        // Still landing (coming down onto the fountain, not yet seated): its wings hurt as well as push then, and a fight
        // that walked in during the landing went from 20 health to dead in 4 s. Hold off until it has sat still a moment.
        if (seatY === null || Math.abs(dragon.position.y - seatY) > 0.6) {
          seatY = dragon.position.y;
          seatSince = Date.now();
        }
        // Low on the fountain is seated; elsewhere it must have held its height a moment (a seated dragon bobs a little).
        const onFountain = fountainY !== null && dragon.position.y <= fountainY + 3;
        if (!onFountain && Date.now() - seatSince < SEATED_MS) {
          note('landing', 'the dragon is still landing: holding off');
          if (d < WING_CLEAR) await retreatFrom(ctx, dragon.position, 800);
          else await sleep(200);
          continue;
        }
        // Its take-off pushes whoever is near on its first tick, before any sign of it; live take-offs came 30 to 47 s
        // after landing. Strike only in the first PERCH_STRIKE_MS, then keep well clear until it leaves.
        if (Date.now() - perchStartedAt > PERCH_STRIKE_MS) {
          if (d < TAKEOFF_CLEAR + 2) {
            note('perch_late', 'the dragon has sat a while and will take off soon: keeping clear');
            await retreatFrom(ctx, dragon.position, 1500);
          } else await sleep(300);
          continue;
        }
        // Rising, from its own height between passes: mineflayer gets no velocity for the dragon (the seed 7 fight saw
        // 0 and was lifted 61 blocks by a dragon that had taken no damage, leaving on its own timer).
        const rising = lastDragonY !== null && dragon.position.y - lastDragonY > 0.25;
        lastDragonY = dragon.position.y;
        if ((hp !== null && perchStartHealth !== null && perchStartHealth - hp >= PERCH_DAMAGE) || rising) {
          if (d < TAKEOFF_CLEAR) {
            note('takeoff', `the dragon is about to take off (health ${hp ?? '?'}, ${rising ? 'rising' : `took ${perchStartHealth! - (hp ?? 0)} this perch`}): getting clear`);
            await retreatFrom(ctx, dragon.position, 1500);
          } else await sleep(200);
          continue;
        }
        // Its head bites whoever stands at it: the fourth live fight lost 19 health in 5 s swinging there. Back off
        // and eat a golden apple (absorption, regeneration) before going in again.
        if (bot.health <= RETREAT_HEALTH) {
          // Out of the wings first (pushes stack while it is not being hit), then heal.
          for (let i = 0; i < 6 && bot.entity.position.distanceTo(dragon.position) < WING_CLEAR && !ctx.signal.aborted && !dropAhead(bot, bot.entity.position.x - dragon.position.x, bot.entity.position.z - dragon.position.z); i++) await retreatFrom(ctx, dragon.position, 600);
          await retreatAndHeal(ctx, dragon.position, evidence);
          continue;
        }
        // Breath on the bot's side: try the other sides of the dragon before waiting it out (eight waits cost a fight
        // its perches).
        const clouds = Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'area_effect_cloud' && e.position) as any[];
        const covered = (p: { x: number; z: number }) => clouds.find((e) => Math.hypot(e.position.x - p.x, e.position.z - p.z) <= ((e.metadata?.[8] as number) ?? 3) + 2);
        const yaw = (dragon as any).yaw ?? 0;
        const head = dragonHeadAt(dragon.position, yaw);
        const nearHead = Math.hypot(bot.entity.position.x - head.x, bot.entity.position.z - head.z) <= HEAD_SIDE + 1.5;
        const sides = [...headSpots(dragon.position, yaw, bot.entity.position), ...perchSides(dragon.position, yaw, bot.entity.position)];
        const spot = sides.find((p) => !covered(p)) ?? sides[0];
        const cloud = covered(spot);
        if (cloud) {
          // Its breath lies where the bot would stand: keep off until it clears, rather than walk back into it.
          note('perch_cloud', 'dragon breath at the attack spot: waiting it out');
          // Wait well clear of the dragon too: waiting 7 blocks off, the seed 7 fight was in its wings when it left.
          if (d < TAKEOFF_CLEAR) await retreatFrom(ctx, dragon.position, 1200);
          else if (Math.hypot(bot.entity.position.x - cloud.position.x, bot.entity.position.z - cloud.position.z) < 10) await retreatFrom(ctx, cloud.position, 1200);
          else await sleep(300);
        } else if (!(nearHead || d <= STRIKE_REACH)) {
          const sy = Math.floor(bot.entity.position.y);
          await travel(ctx, spot.x, sy, spot.z, 1.5, 4000);
        } else {
          // Swings that do not lower its health are out of reach (and its head bites meanwhile): step in closer.
          const hpNow = dragonHealth(dragon);
          if (hpNow !== null && lastStrikeHealth !== null && hpNow >= lastStrikeHealth) dryStrikes++;
          else dryStrikes = 0;
          lastStrikeHealth = hpNow;
          if (dryStrikes >= 6) {
            dryStrikes = 0;
            note('dry', `six swings without hurting it at ${d.toFixed(1)} blocks: stepping in`);
            const n = Math.hypot(bot.entity.position.x - dragon.position.x, bot.entity.position.z - dragon.position.z) || 1;
            await travel(ctx, dragon.position.x + ((bot.entity.position.x - dragon.position.x) / n) * 3.5, Math.floor(bot.entity.position.y), dragon.position.z + ((bot.entity.position.z - dragon.position.z) / n) * 3.5, 1, 3000);
          }
          await bestWeaponInHand(bot);
          // Beside the head: every swing at the head part. Elsewhere: head and body by turns.
          swings++;
          await meleeStrike(bot, dragonMeleeTarget(dragon, nearHead ? 0 : swings, head), { crit: canJumpCrit(bot), sprintReset: true, reach: nearHead ? 4.5 : STRIKE_REACH });
          note('strike', `struck the perched dragon (${swings} swings); dragon health ${dragonHealth(dragon) ?? '?'}, bot health ${bot.health.toFixed(0)}`);
          // Its wings push whoever is near every tick, outward and up, except for the 10 ticks after it is hurt: a swing
          // every ~11 ticks keeps that window nearly closed. At 13 ticks the pushes stacked and threw bots 60 blocks up.
          await sleep(STRIKE_EVERY_MS);
        }
      } else if (hasBowAndArrows(bot) && dragon.position.distanceTo(bot.entity.position) <= 60) {
        // In flight is the time to use the bow (a perched dragon shrugs arrows off), at any range it reaches.
        note('shoot_dragon', `shooting the flying dragon at ${dragon.position.floored()}; dragon health ${dragonHealth(dragon) ?? '?'}, arrows ${bagCounts(bot).arrow ?? 0}`);
        if (!(await equipItem(bot, 'bow', 'hand'))) {
          await shootBowAt(bot, dragon, 1000, { stopIf: () => body.reflexActive, longRange: true });
        }
        await sleep(300);
      } else {
        await toPost();
      }
    }

    evidence.push(`crystals broken: ${crystalsBroken}`);
    if (ctx.signal.aborted) return { status: 'interrupted', cause: 'interrupted', message: 'Dragon fight cancelled.', evidence };
    return { status: 'partial', cause: 'no_progress', message: `Dragon fight timed out after ${args.timeoutSec} s.`, evidence };
    };
    try {
      return await Promise.race([fightLoop(), victory]);
    } finally {
      finished = true;
      bot.clearControlStates();
    }
  },
};
