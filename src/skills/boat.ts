import type { Bot } from 'mineflayer';
import { pickUpDrops } from './collect_drops.js';
import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { SkillContext } from './contract.js';
import { equipItem } from './equip.js';
import { sleep } from './world.js';

/**
 * Boat helpers for crossing rivers and oceans during long travel (`go_to`, `explore_for`).
 * Used only when a boat is already held and wide water lies ahead; normal puddles use pathfinder wading.
 */

export function isBoatItem(name: string): boolean {
  return /_(boat|raft)$/.test(name);
}

export function heldBoatName(items: ReadonlyArray<{ name: string }>): string | null {
  return items.find((i) => isBoatItem(i.name))?.name ?? null;
}

export function shouldUseBoat(waterAhead: number, hasBoat: boolean, flatDist: number): boolean {
  return hasBoat && flatDist >= 10 && waterAhead >= 5;
}

const isWaterBlock = (b: any): boolean => Boolean(b) && (b.name === 'water' || b.name === 'flowing_water');

/** Counts water columns along the horizontal heading from the bot's feet/surface, up to `maxCheck` blocks. */
export function waterStretchAhead(bot: Bot, dx: number, dz: number, maxCheck = 12): number {
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return 0;
  const me = bot.entity.position;
  const ux = dx / len;
  const uz = dz / len;
  let water = 0;
  for (let d = 1; d <= maxCheck; d++) {
    const x = Math.floor(me.x + ux * d);
    const z = Math.floor(me.z + uz * d);
    const y0 = Math.floor(me.y);
    const hit = [y0, y0 - 1, y0 + 1].some((y) => isWaterBlock(bot.blockAt(new Vec3(x, y, z))));
    if (hit) water++;
    else if (water > 0) break;
  }
  return water;
}

function findWaterSpot(bot: Bot, dx: number, dz: number): Vec3 | null {
  const me = bot.entity.position;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  for (let d = 1; d <= 4; d++) {
    const cx = Math.floor(me.x + ux * d);
    const cz = Math.floor(me.z + uz * d);
    for (let dy = 1; dy >= -2; dy--) {
      const pos = new Vec3(cx, Math.floor(me.y) + dy, cz);
      const b = bot.blockAt(pos);
      const above = bot.blockAt(pos.offset(0, 1, 0));
      if (isWaterBlock(b) && above && (above.name === 'air' || above.name === 'cave_air')) return pos;
    }
  }
  return null;
}

function nearestBoatEntity(bot: Bot, near: Vec3, maxDist = 5): any | null {
  let best: any = null;
  let bestD = maxDist;
  for (const e of Object.values(bot.entities)) {
    if (!e?.position || !e.name || !isBoatItem(e.name) || (e as any).isValid === false) continue;
    const d = e.position.distanceTo(near);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

function shoreReached(bot: Bot, dx: number, dz: number): boolean {
  const me = bot.entity.position;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const ahead = bot.blockAt(new Vec3(Math.floor(me.x + ux * 2), Math.floor(me.y), Math.floor(me.z + uz * 2)));
  const aheadDown = bot.blockAt(new Vec3(Math.floor(me.x + ux * 2), Math.floor(me.y) - 1, Math.floor(me.z + uz * 2)));
  return Boolean(ahead && !isWaterBlock(ahead) && aheadDown && aheadDown.boundingBox === 'block' && !isWaterBlock(aheadDown));
}

/**
 * Places a held boat on water, rows toward `(targetX, targetZ)` until reaching shore, range, or `shouldStop()`,
 * then dismounts and recovers the boat if safe. Returns whether boat travel ran and moved the bot across water.
 */
/**
 * Gets out of a vehicle. mineflayer's dismount sends "jump", which 1.21.2+ servers ignore: there, getting out is the
 * sneak key. A live run sat in its boat for 20 minutes after a crossing. Holds sneak until the bot is out.
 */
export async function leaveVehicle(bot: any, log: (l: string) => void = () => undefined): Promise<boolean> {
  if (!bot.vehicle) return true;
  try {
    bot.dismount();
  } catch {
    // not mounted after all
  }
  for (let i = 0; i < 3 && bot.vehicle; i++) {
    bot.setControlState('sneak', true);
    await sleep(400);
    bot.setControlState('sneak', false);
    await sleep(200);
  }
  if (bot.vehicle) log('[boat] could not get out of the vehicle');
  return !bot.vehicle;
}

export async function crossWaterByBoat(
  ctx: SkillContext,
  targetX: number,
  targetZ: number,
  range: number,
  shouldStop: () => boolean = () => false
): Promise<{ used: boolean; stopped: boolean }> {
  const bot: any = ctx.bot;
  const boatItem = heldBoatName(bot.inventory.items());
  if (!boatItem || typeof bot.mount !== 'function' || typeof bot.moveVehicle !== 'function') return { used: false, stopped: false };
  const p0 = bot.entity.position;
  const dx0 = targetX - p0.x;
  const dz0 = targetZ - p0.z;
  const waterCount = waterStretchAhead(bot, dx0, dz0, 12);
  if (!shouldUseBoat(waterCount, true, Math.hypot(dx0, dz0))) return { used: false, stopped: false };

  const spot = findWaterSpot(bot, dx0, dz0);
  if (!spot) return { used: false, stopped: false };

  const err = await equipItem(bot, boatItem, 'hand');
  if (err) return { used: false, stopped: false };

  try {
    await bot.lookAt(spot.offset(0.5, 1.0, 0.5), true);
    bot.activateItem();
  } catch {
    return { used: false, stopped: false };
  }

  let boat: any = null;
  for (let i = 0; i < 10; i++) {
    await sleep(100);
    boat = nearestBoatEntity(bot, spot.offset(0.5, 0.5, 0.5), 5);
    if (boat) break;
  }
  if (!boat) return { used: false, stopped: false };

  let stopped = false;
  try {
    await bot.mount(boat);
    ctx.log(`[boat] mounted ${boat.name} to cross water toward ${Math.floor(targetX)} ${Math.floor(targetZ)}`);
    const until = Date.now() + 45000;
    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    while (Date.now() < until && !ctx.signal.aborted) {
      if (body.reflexActive) {
        await body.waitForRelease(ctx.signal);
        if (ctx.signal.aborted) break;
      }
      if (shouldStop()) {
        stopped = true;
        break;
      }
      const me = bot.entity.position;
      const dx = targetX - me.x;
      const dz = targetZ - me.z;
      const flat = Math.hypot(dx, dz);
      if (flat <= range + 2 || shoreReached(bot, dx, dz)) break;

      const yaw = Math.atan2(-dx, -dz);
      await bot.look(yaw, 0, true);
      // On 1.21.2+ the client's movement keys are the vehicle input (player_input, sent every tick from the control
      // states), so moveVehicle alone was overwritten at once and the boat never moved: hold forward as well.
      bot.setControlState('forward', true);
      bot.moveVehicle(0, 1);
      await sleep(150);

      const moved = bot.entity.position.distanceTo(lastPos);
      lastPos = bot.entity.position.clone();
      if (moved < 0.05) {
        if (++stuckTicks >= 16) break;
      } else {
        stuckTicks = 0;
      }
    }
  } catch {
    // dismount in finally
  } finally {
    bot.setControlState('forward', false);
    try {
      bot.moveVehicle(0, 0);
    } catch {
      // ignore
    }
    await leaveVehicle(bot, ctx.log);
  }

  // Recover the boat item if it is right next to us and safe.
  await sleep(150);
  if (!ctx.signal.aborted && !body.reflexActive && boat?.isValid !== false && boat.position.distanceTo(bot.entity.position) <= 4) {
    try {
      const at = boat.position.clone();
      for (let hit = 0; hit < 4 && boat.isValid !== false; hit++) {
        await bot.lookAt(boat.position.offset(0, 0.3, 0), true);
        bot.attack(boat);
        await sleep(150);
      }
      // The broken boat drops as an item: take it back, or the next water is crossed swimming (seed 42's stronghold
      // search lost its only boat this way and spent its run stuck in the sea).
      await pickUpDrops(ctx, { radius: 6, around: at, wanted: (n) => /_boat$|_raft$/.test(n), windowMs: 4000 }).catch(() => undefined);
    } catch {
      // boat may stay in water
    }
  }
  return { used: true, stopped };
}
