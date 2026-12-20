import type { Bot } from 'mineflayer';
import { pickUpDrops } from './collect_drops.js';
import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { runSkill, SkillContext } from './contract.js';
import { equipItem } from './equip.js';
import { sleep } from './world.js';
import { craftSkill } from './craft.js';
import { bagCounts } from './store.js';
import { chopTreeSkill } from './chop_tree.js';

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

/** Water, or a plant that grows in it (kelp and seagrass fill the cell with water: a boat floats over them). */
const isWaterBlock = (b: any): boolean => Boolean(b) && /^(water|flowing_water|kelp|kelp_plant|seagrass|tall_seagrass|sea_pickle|bubble_column)$/.test(b.name);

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

/** Blocks per tick a driven boat covers on open water (vanilla tops out near 0.4). */
export const BOAT_STEP = 0.35;
/** Half the width of a boat's hull. */
const HULL = 0.7;

/**
 * Whether a boat floating at height `y` can sit with its centre at (x, z): every corner of the hull over water (or
 * waterlogged/air above water), nothing solid at the hull's height.
 */
export function boatFits(blockAt: (x: number, y: number, z: number) => { name: string; boundingBox?: string } | null, x: number, y: number, z: number): boolean {
  const by = Math.floor(y);
  for (const [ox, oz] of [[-HULL, -HULL], [HULL, -HULL], [-HULL, HULL], [HULL, HULL], [0, 0]]) {
    const cx = Math.floor(x + ox);
    const cz = Math.floor(z + oz);
    const at = blockAt(cx, by, cz);
    if (!at || at.boundingBox === 'block') return false;
    // Floats on water: the block at its height or the one under it is water.
    if (!isWaterBlock(at) && !isWaterBlock(blockAt(cx, by - 1, cz))) return false;
    const over = blockAt(cx, by + 1, cz);
    if (over && over.boundingBox === 'block') return false;
  }
  return true;
}

/**
 * Drives a boat the bot sits in: each step moves it BOAT_STEP along (dx, dz) where the hull fits and sends the server
 * the new position, keeping in step when the server sends one back (a refused move).
 */
function boatDriver(bot: any, boat: any): { step: (dx: number, dz: number) => boolean; stop: () => void } {
  let pos: Vec3 = boat.position.clone();
  const onServer = (p: any) => {
    pos = new Vec3(p.x, p.y, p.z);
  };
  bot._client?.on?.('vehicle_move', onServer);
  const blockAt = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
  return {
    step(dx: number, dz: number): boolean {
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) return false;
      const nx = pos.x + (dx / len) * BOAT_STEP;
      const nz = pos.z + (dz / len) * BOAT_STEP;
      if (!boatFits(blockAt, nx, pos.y, nz)) return false;
      pos = new Vec3(nx, pos.y, nz);
      const yawDeg = (Math.atan2(-dx, dz) * 180) / Math.PI;
      try {
        bot._client.write('vehicle_move', { x: pos.x, y: pos.y, z: pos.z, yaw: yawDeg, pitch: 0, onGround: false });
      } catch {
        return false;
      }
      boat.position = pos.clone();
      bot.entity.position = pos.offset(0, 0.45, 0);
      return true;
    },
    stop() {
      bot._client?.removeListener?.('vehicle_move', onServer);
    },
  };
}

/** Plank item matching a boat or raft item name (e.g. 'oak_boat' -> 'oak_planks', 'bamboo_raft' -> 'bamboo_planks'). */
export function boatPlankItem(boatName: string): string {
  return `${boatName.replace(/_(boat|raft)$/, '')}_planks`;
}

function hasCraftingTableNearOrHeld(bot: any): boolean {
  return (
    bot.inventory.items().some((i: any) => i.name === 'crafting_table') ||
    Boolean(bot.findBlock?.({ matching: (b: any) => b.name === 'crafting_table', maxDistance: 32 }))
  );
}

/** Returns a boat item name (e.g. 'oak_boat') craftable from held planks (5+) or overworld logs (2+); null otherwise. */
export function craftableBoatName(counts: Record<string, number>): string | null {
  for (const [k, n] of Object.entries(counts)) {
    if (n <= 0) continue;
    if (k.endsWith('_planks') && n >= 5) {
      const wood = k.slice(0, -'_planks'.length);
      if (!/^(crimson|warped)$/.test(wood)) return wood === 'bamboo' ? 'bamboo_raft' : `${wood}_boat`;
    }
  }
  for (const [k, n] of Object.entries(counts)) {
    if (n >= 2 && k.endsWith('_log') && !k.startsWith('stripped_')) {
      const wood = k.slice(0, -'_log'.length);
      return `${wood}_boat`;
    }
  }
  return null;
}

export async function crossWaterByBoat(
  ctx: SkillContext,
  targetX: number,
  targetZ: number,
  range: number,
  shouldStop: () => boolean = () => false
): Promise<{ used: boolean; stopped: boolean }> {
  const bot: any = ctx.bot;
  if (typeof bot.mount !== 'function' || typeof bot.moveVehicle !== 'function') return { used: false, stopped: false };
  const p0 = bot.entity.position;
  const dx0 = targetX - p0.x;
  const dz0 = targetZ - p0.z;
  const waterCount = waterStretchAhead(bot, dx0, dz0, 12);
  if (!shouldUseBoat(waterCount, true, Math.hypot(dx0, dz0))) return { used: false, stopped: false };

  let boatItem = heldBoatName(bot.inventory.items());
  if (!boatItem) {
    let toCraft = craftableBoatName(bagCounts(bot));
    const needTable = !hasCraftingTableNearOrHeld(bot);
    if (!toCraft && Math.hypot(dx0, dz0) >= 64 && !bot.entity.isInWater && String(bot.game?.dimension ?? '').includes('overworld')) {
      const rc = await runSkill(chopTreeSkill, ctx, { count: needTable ? 3 : 2 }).catch(() => undefined);
      if (rc && rc.status !== 'done') ctx.log(`[boat] wood for boat failed (${rc.status}): ${rc.message}`);
      toCraft = craftableBoatName(bagCounts(bot));
    }
    if (!toCraft) return { used: false, stopped: false };
    // craftSkill never expands intermediate ingredients, so raw logs must become planks first (mirrors shelter.ts bed bug).
    const plankItem = boatPlankItem(toCraft);
    if (needTable && !ctx.signal.aborted) {
      const counts = bagCounts(bot);
      const planksNow = Object.entries(counts).reduce((m, [k, n]) => (k.endsWith('_planks') && n > m ? n : m), 0);
      if (planksNow < 4) {
        const rp = await runSkill(craftSkill, ctx, { item: '#planks', count: 4 });
        if (rp.status !== 'done') ctx.log(`[boat] planks for boat table failed (${rp.status}): ${rp.message}`);
      }
      if (!ctx.signal.aborted) {
        const rt = await runSkill(craftSkill, ctx, { item: 'crafting_table', count: 1 });
        if (rt.status !== 'done') ctx.log(`[boat] crafting_table for boat failed (${rt.status}): ${rt.message}`);
      }
    }
    const havePlanks = bagCounts(bot)[plankItem] ?? 0;
    if (havePlanks < 5 && !ctx.signal.aborted) {
      const rp = await runSkill(craftSkill, ctx, { item: plankItem, count: 5 - havePlanks });
      if (rp.status !== 'done') ctx.log(`[boat] ${plankItem} for ${toCraft} failed (${rp.status}): ${rp.message}`);
    }
    const rb = await runSkill(craftSkill, ctx, { item: toCraft, count: 1 });
    if (rb.status !== 'done') ctx.log(`[boat] crafting ${toCraft} failed (${rb.status}): ${rb.message}`);
    boatItem = heldBoatName(bot.inventory.items());
    if (!boatItem) return { used: false, stopped: false };
  }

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
  if (!boat) {
    ctx.log(`[boat] could not set the boat down on the water at ${spot}`);
    return { used: false, stopped: false };
  }

  let stopped = false;
  let driverStop: (() => void) | null = null;
  let driverRef: { step: (dx: number, dz: number) => boolean } | null = null;
  let shoreAim: { x: number; z: number } | null = null;
  try {
    let mountTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bot.mount(boat),
        new Promise<never>((_, reject) => {
          mountTimer = setTimeout(() => reject(new Error('mount timed out after 5 s')), 5000);
        }),
      ]);
    } finally {
      if (mountTimer) clearTimeout(mountTimer);
    }
    ctx.log(`[boat] mounted ${boat.name} to cross water toward ${Math.floor(targetX)} ${Math.floor(targetZ)}`);
    // Rows for as long as it keeps moving (a boat covers about 8 blocks a second; 45 s ran out mid-ocean).
    const until = Date.now() + 180000;
    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;
    let shore: { x: number; z: number } | null = null;
    let shoreUntil = 0;
    let detours = 0;
    let unwedged = false;
    const driver = boatDriver(bot, boat);
    driverStop = driver.stop;
    driverRef = driver;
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
        shoreAim = s;
        shoreUntil = Date.now() + 30000;
        continue;
      }

      const yaw = Math.atan2(-dx, -dz);
      await bot.look(yaw, 0, true);
      // The client steering a boat moves it itself and tells the server where it went (vehicle_move); the server only
      // checks the move. mineflayer has no boat physics, so the keys alone never moved it: drive it here.
      for (let t = 0; t < 3; t++) {
        driver.step(dx, dz);
        await sleep(50);
      }

      const moved = bot.entity.position.distanceTo(lastPos);
      lastPos = bot.entity.position.clone();
      if (moved < 0.05) {
        // Not moving in the first seconds: back off and turn once, it may be wedged against the bank.
        if (stuckTicks === 10 && !unwedged) {
          unwedged = true;
          ctx.log(`[boat] not moving (${bot.vehicle ? 'seated' : 'NOT seated'}, boat at ${boat.position?.floored?.()}); backing off and turning`);
          for (let t = 0; t < 10; t++) {
            driver.step(-dx, -dz);
            await sleep(50);
          }
          for (let t = 0; t < 10; t++) {
            driver.step(-dz, dx);
            await sleep(50);
          }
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
    // Right up to the bank before getting out: from a block off it, the server found no dry spot beside the boat and
    // stood the bot on top of it, over the water (the boat diagnostic).
    if (driverRef && !ctx.signal.aborted) {
      const me = bot.entity.position;
      const tx = shoreAim ? shoreAim.x - me.x : targetX - me.x;
      const tz = shoreAim ? shoreAim.z - me.z : targetZ - me.z;
      for (let t = 0; t < 30 && driverRef.step(tx, tz); t++) await sleep(50);
      await sleep(200);
    }
  } catch {
    // dismount in finally
  } finally {
    driverStop?.();
    bot.setControlState('forward', false);
    try {
      bot.moveVehicle(0, 0);
    } catch {
      // ignore
    }
    const wasSeated = Boolean(bot.vehicle);
    const out = await leaveVehicle(bot, ctx.log);
    await sleep(300);
    ctx.log(`[boat] ${wasSeated ? (out ? 'got out' : 'still seated') : 'was not seated'} at ${bot.entity.position.floored()}`);
  }

  // Recover the boat item if it is right next to us and safe.
  await sleep(150);
  const boatsHeld = () => bot.inventory.items().filter((i: any) => isBoatItem(i.name)).length;
  ctx.log(`[boat] recovering: boat ${boat?.isValid === false ? 'gone' : `at ${boat?.position?.floored?.()}, ${boat?.position?.distanceTo?.(bot.entity.position)?.toFixed(1)} blocks off`}, reflex ${body.reflexActive ? 'active' : 'idle'}`);
  if (!ctx.signal.aborted && !body.reflexActive && boat?.isValid !== false && boat.position.distanceTo(bot.entity.position) <= 4) {
    try {
      const at = boat.position.clone();
      // A boat breaks past 40 damage: ten times the hit's damage, scaled down by the attack cooldown, wearing off a
      // point a tick. Quick punches never got there; a sword at full swing does 60 at once.
      const weapon = bot.inventory.items().find((i: any) => /_(sword|axe)$/.test(i.name));
      if (weapon) await bot.equip(weapon, 'hand').catch(() => undefined);
      const gap = weapon ? 700 : 300;
      await sleep(gap);
      for (let hit = 0; hit < (weapon ? 6 : 16) && boat.isValid !== false; hit++) {
        await bot.lookAt(boat.position.offset(0, 0.3, 0), true);
        bot.attack(boat);
        await sleep(gap);
      }
      // The broken boat drops as an item: take it back, or the next water is crossed swimming (seed 42's stronghold
      // search lost its only boat this way and spent its run stuck in the sea).
      ctx.log(`[boat] after the hits the boat is ${boat.isValid === false ? 'broken' : 'still there'}`);
      await pickUpDrops(ctx, { radius: 6, around: at, wanted: (n) => /_boat$|_raft$/.test(n), windowMs: 4000 }).catch(() => undefined);
      ctx.log(`[boat] boats held after pickup: ${boatsHeld()}`);
    } catch (err) {
      ctx.log(`[boat] recovery failed: ${(err as Error).message}`);
    }
  }
  return { used: true, stopped };
}
