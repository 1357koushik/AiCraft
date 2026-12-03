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
  let fallback: Vec3 | null = null;
  for (let d = 1; d <= 4; d++) {
    const cx = Math.floor(me.x + ux * d);
    const cz = Math.floor(me.z + uz * d);
    for (let dy = 1; dy >= -2; dy--) {
      const pos = new Vec3(cx, Math.floor(me.y) + dy, cz);
      const b = bot.blockAt(pos);
      const above = bot.blockAt(pos.offset(0, 1, 0));
      if (!(isWaterBlock(b) && above && (above.name === 'air' || above.name === 'cave_air'))) continue;
      // Water on all four sides too: a boat set down against the bank wedged there and never moved (seed 42).
      const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([ox, oz]) => isWaterBlock(bot.blockAt(pos.offset(ox, 0, oz))));
      if (open) return pos;
      fallback ??= pos;
    }
  }
  return fallback;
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

/** Land a boat can be beached on: at the column (x, z), the block level with the boat is not water and stands on solid ground. */
function landAt(bot: Bot, x: number, y: number, z: number): boolean {
  const at = bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)));
  const down = bot.blockAt(new Vec3(Math.floor(x), Math.floor(y) - 1, Math.floor(z)));
  return Boolean(at && !isWaterBlock(at) && down && down.boundingBox === 'block' && !isWaterBlock(down));
}

function shoreReached(bot: Bot, dx: number, dz: number): boolean {
  const me = bot.entity.position;
  const len = Math.hypot(dx, dz) || 1;
  return landAt(bot, me.x + (dx / len) * 2, me.y, me.z + (dz / len) * 2);
}

/** Whether the bot (in a boat or swimming) is over water rather than beside land it can step onto. */
export function overWater(bot: Bot): boolean {
  const me = bot.entity.position;
  const under = bot.blockAt(new Vec3(Math.floor(me.x), Math.floor(me.y) - 1, Math.floor(me.z)));
  const at = bot.blockAt(new Vec3(Math.floor(me.x), Math.floor(me.y), Math.floor(me.z)));
  return isWaterBlock(under) || isWaterBlock(at);
}

/**
 * The nearest land within `maxDist` blocks, looking every 15 degrees, with the heading (dx, dz) preferred: a turn
 * away from it costs up to 16 extra blocks. A crossing that reached its waypoint in open sea rows there before getting
 * out; getting out mid-sea lost seed 20261109's only boat and stranded its stronghold search 300 blocks short.
 */
export function nearestShore(bot: Bot, dx: number, dz: number, maxDist = 48): { x: number; z: number; dist: number } | null {
  const me = bot.entity.position;
  const heading = Math.atan2(dz, dx);
  let best: { x: number; z: number; dist: number; cost: number } | null = null;
  for (let a = 0; a < 24; a++) {
    const ang = (a * Math.PI) / 12;
    const ux = Math.cos(ang);
    const uz = Math.sin(ang);
    let turn = Math.abs(ang - heading) % (2 * Math.PI);
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    for (let d = 1; d <= maxDist; d++) {
      const x = me.x + ux * d;
      const z = me.z + uz * d;
      if (!landAt(bot, x, me.y, z)) continue;
      const cost = d + (turn / Math.PI) * 16;
      if (!best || cost < best.cost) best = { x, z, dist: d, cost };
      break;
    }
  }
  return best ? { x: best.x, z: best.z, dist: best.dist } : null;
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
    // Rows for as long as it keeps moving (a boat covers about 8 blocks a second; 45 s ran out mid-ocean).
    const until = Date.now() + 180000;
    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    let shore: { x: number; z: number } | null = null;
    let shoreUntil = 0;
    let detours = 0;
    let unwedged = false;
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
      let dx = targetX - me.x;
      let dz = targetZ - me.z;
      const flat = Math.hypot(dx, dz);
      if (shore) {
        // Making for land before getting out.
        dx = shore.x - me.x;
        dz = shore.z - me.z;
        if (shoreReached(bot, dx, dz) || Math.hypot(dx, dz) < 1.5 || !overWater(bot) || Date.now() > shoreUntil) break;
      } else if (shoreReached(bot, dx, dz)) {
        break;
      } else if (flat <= range + 2) {
        if (!overWater(bot)) break;
        const s = nearestShore(bot, dx, dz);
        if (!s) {
          ctx.log('[boat] reached the waypoint in open water, no land within 48 blocks; getting out here');
          break;
        }
        ctx.log(`[boat] reached the waypoint in open water; rowing ${s.dist} blocks to land at ${Math.floor(s.x)} ${Math.floor(s.z)} before getting out`);
        shore = s;
        shoreUntil = Date.now() + 30000;
        continue;
      }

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
        // Not moving in the first seconds: back off and turn once, it may be wedged against the bank.
        if (stuckTicks === 10 && !unwedged) {
          unwedged = true;
          ctx.log(`[boat] not moving (${bot.vehicle ? 'seated' : 'NOT seated'}, boat at ${boat.position?.floored?.()}); backing off and turning`);
          bot.setControlState('forward', false);
          bot.setControlState('back', true);
          bot.moveVehicle(0, -1);
          await sleep(800);
          bot.setControlState('back', false);
          await bot.look(yaw + Math.PI / 2, 0, true);
          bot.setControlState('forward', true);
          bot.moveVehicle(0, 1);
          await sleep(800);
        }
        if (++stuckTicks >= 16) {
          // Bumped into a bank too high to step onto, or caught on something: make for the nearest land instead of
          // getting out into the water (twice at most).
          stuckTicks = 0;
          const s = overWater(bot) && detours < 2 ? nearestShore(bot, dx, dz) : null;
          if (!s) break;
          detours++;
          ctx.log(`[boat] stuck on the water; rowing to land at ${Math.floor(s.x)} ${Math.floor(s.z)}`);
          shore = s;
          shoreUntil = Date.now() + 30000;
        }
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
