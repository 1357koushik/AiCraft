import { Vec3 } from 'vec3';
import { goals } from 'mineflayer-pathfinder';
import { SkillContext } from './contract.js';
import { goTo, sleep } from './world.js';
import { pickUpDrops } from './collect_drops.js';
import { body } from '../reflexes/body.js';
import { runSkill } from './contract.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { pickBridgeBlock } from './void_bridge.js';
import { FluidBlockAt, fluidAimPoint } from './fluid_aim.js';
import { equipFastest, tunnelToward } from './dig_stairs.js';
import { dropJunk } from './junk.js';
/** Empty space: caves are full of cave_air, not air (casting found no pit cell in a cave on seed 7 for that). */
const AIR_LIKE = /^(air|cave_air|void_air)$/;

/**
 * Obsidian without a pickaxe-and-lava-lake gamble: carry lava to dry ground in a bucket, pour it into a one-block pit,
 * pour water beside the pit so it runs in and turns the lava to obsidian, take the water back, and mine the obsidian.
 * Natural obsidian sits by lava, which `mine` refuses as a hazard, and no recipe makes it; the ladder from a fresh spawn
 * needs ten for a Nether portal. Needs a diamond pickaxe, an empty bucket and a water bucket.
 */

const count = (bot: any, name: string) => bot.inventory.items().filter((i: any) => i.name === name).reduce((a: number, i: any) => a + i.count, 0);
const isSolid = (b: any) => Boolean(b && b.boundingBox === 'block');
/** How far from the lava pool the casting is done. */
const WORK_FROM_LAVA = 10;
const FLAMMABLE = /(_log|_planks|_leaves|_wool|grass|hay|bookshelf|tnt|vine|_carpet)$/;

/** Still lava blocks within `radius` the bot can stand next to on solid ground, nearest first. */
export function findLavaSources(bot: any, radius: number): Vec3[] {
  const id = bot.registry.blocksByName.lava?.id;
  if (id === undefined) return [];
  const me = bot.entity.position;
  // Not by a mob spawner: seed 7 cast at the same pool beside a cave spider spawner twice, and the spiders first broke
  // every dig and then killed the bot.
  const spawnerId = bot.registry.blocksByName.spawner?.id;
  const spawners = spawnerId === undefined ? [] : ((bot.findBlocks({ matching: spawnerId, maxDistance: radius + SPAWNER_CLEARANCE, count: 8 }) as Vec3[]) ?? []);
  return (bot.findBlocks({ matching: (b: any) => b.type === id && (b.metadata ?? 0) === 0, maxDistance: radius, count: 64 }) as Vec3[])
    .filter((p) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => isSolid(bot.blockAt(p.offset(dx, 0, dz))) && !bot.blockAt(p.offset(dx, 1, dz))?.name?.includes('lava')))
    .filter((p) => !spawners.some((s) => s.distanceTo(p) < SPAWNER_CLEARANCE))
    // Not down among the bedrock (y -64 to -60): seed 7 went to a lake at y -62 run after run, and bedrock round it left
    // no stand with a line to any of its sources.
    .filter((p) => p.y >= LOWEST_LAVA_Y)
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
}

/** Lava lower than this lies among the bedrock and is not cast from. */
const LOWEST_LAVA_Y = -58;
/** Lava this close to a mob spawner is not cast from. */
const SPAWNER_CLEARANCE = 20;

/** The nearest still lava block within `radius` that the bot can stand next to on solid ground, or null. */
export function findLavaSource(bot: any, radius: number): Vec3 | null {
  const id = bot.registry.blocksByName.lava?.id;
  if (id === undefined) return null;
  const me = bot.entity.position;
  const found = (bot.findBlocks({ matching: (b: any) => b.type === id && (b.metadata ?? 0) === 0, maxDistance: radius, count: 64 }) as Vec3[])
    .filter((p) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => isSolid(bot.blockAt(p.offset(dx, 0, dz))) && !bot.blockAt(p.offset(dx, 1, dz))?.name?.includes('lava')))
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
  return found[0] ?? null;
}

/**
 * A pit cell for the casting: a solid, non-flammable block on the ground next to the bot (not under it) whose four
 * sides and floor are solid, so the lava poured into it cannot run, and with air above it. Null when none is near.
 */
export function findPitCell(bot: any): Vec3 | null {
  const feet = bot.entity.position.floored();
  // Right beside the feet first: from there the aim into the pit is steep; from two blocks out it clipped the near rim.
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
    const pit = feet.offset(dx, -1, dz);
    const b = bot.blockAt(pit);
    if (!isSolid(b) || FLAMMABLE.test(b.name) || /obsidian|bedrock|chest|furnace/.test(b.name)) continue;
    if (!AIR_LIKE.test(bot.blockAt(pit.offset(0, 1, 0))?.name ?? '')) continue;
    if (!isSolid(bot.blockAt(pit.offset(0, -1, 0)))) continue;
    const walls = [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([wx, wz]) => {
      const w = bot.blockAt(pit.offset(wx, 0, wz));
      return isSolid(w) && !FLAMMABLE.test(w.name);
    });
    if (walls) return pit;
  }
  return null;
}

/**
 * A pit made where none is ready: a solid block beside the feet with air over it, its missing sides and floor filled
 * from the blocks carried (at most four). Stage 3 on seed 20261109 stood where no cell beside it had all four walls.
 */
async function buildPitCell(ctx: SkillContext, evidence: string[]): Promise<Vec3 | null> {
  const bot: any = ctx.bot;
  const feet = bot.entity.position.floored();
  const filler = () => pickBridgeBlock(bagCounts(bot));
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const pit = feet.offset(dx, -1, dz);
    const b = bot.blockAt(pit);
    if (!isSolid(b) || FLAMMABLE.test(b.name) || /obsidian|bedrock|chest|furnace/.test(b.name)) continue;
    if (!AIR_LIKE.test(bot.blockAt(pit.offset(0, 1, 0))?.name ?? '')) continue;
    const around = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]].map(([x, y, z]) => pit.offset(x, y, z));
    // The cell under the bot's feet is one wall; it must already hold.
    const missing = around.filter((c) => !(isSolid(bot.blockAt(c)) && !FLAMMABLE.test(bot.blockAt(c).name)));
    if (missing.some((c) => c.x === feet.x && c.z === feet.z && c.y === feet.y - 1)) continue;
    if (missing.length > 4 || (missing.length && (!filler() || (bagCounts(bot)[filler()!] ?? 0) < missing.length))) continue;
    let ok = true;
    for (const c of missing) {
      const r = await runSkill(placeSkill, ctx, { item: filler()!, x: c.x, y: c.y, z: c.z });
      if (r.status !== 'done') {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    evidence.push(`built a pit at ${pit} (${missing.length} block(s) placed round it)`);
    return pit;
  }
  return null;
}

/**
 * A cell to stand on within bucket reach of the lava source `src`: solid floor that is not lava, two open cells, and no
 * lava beside the feet or under them, nearest first. Null when there is none.
 */
export function lavaStand(bot: any, src: Vec3): Vec3 | null {
  const isLava = (p: Vec3) => /lava/.test(bot.blockAt(p)?.name ?? '');
  const surface = src.offset(0.5, 0.9, 0.5);
  const me = bot.entity.position;
  let best: { p: Vec3; d: number } | null = null;
  // Failing an open one, a stand cut into the rock: on seed 42 the deep lava sat in a pocket sealed in deepslate,
  // with air over it and no floor beside it anywhere.
  let dug: { p: Vec3; d: number } | null = null;
  const diggable = (q: Vec3) => {
    const b = bot.blockAt(q);
    return Boolean(b) && !/lava|water|bedrock|obsidian|chest|furnace|spawner/.test(b.name);
  };
  for (let dx = -4; dx <= 4; dx++)
    for (let dz = -4; dz <= 4; dz++)
      for (const dy of [1, 2, 0, 3]) {
        const p = src.offset(dx, dy, dz);
        if (dx === 0 && dz === 0) continue;
        const floor = bot.blockAt(p.offset(0, -1, 0));
        if (!isSolid(floor) || isLava(p.offset(0, -1, 0))) continue;
        if (isLava(p) || isLava(p.offset(0, 1, 0))) continue;
        const closed = isSolid(bot.blockAt(p)) || isSolid(bot.blockAt(p.offset(0, 1, 0)));
        if (closed && !(diggable(p) && diggable(p.offset(0, 1, 0)))) continue;
        // No lava level with the feet (one step would be into it); lava beside the floor, one down, is the lake's edge:
        // refusing it left no stand anywhere on a lava lake's shore at y -55 (seed 42).
        if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ox, oz]) => isLava(p.offset(ox, 0, oz)) || isLava(p.offset(ox, 1, oz)))) continue;
        if (p.offset(0.5, 1.62, 0.5).distanceTo(surface) > 4.3) continue;
        // It must see the lava, its own two cells counted open (they are dug out first): a stand cut into the rock on the
        // wrong side looked at stone, and seed 42 found "no clear line" from every one.
        const opened = (x: number, y: number, z: number) => (x === p.x && z === p.z && (y === p.y || y === p.y + 1) ? { name: 'air', boundingBox: 'empty' } : bot.blockAt(new Vec3(x, y, z)));
        if (!fluidAimPoint(opened as FluidBlockAt, p.offset(0.5, 1.62, 0.5), src, 'lava')) continue;
        const d = p.distanceTo(me);
        if (closed) {
          if (!dug || d < dug.d) dug = { p, d };
        } else if (!best || d < best.d) best = { p, d };
      }
  return best?.p ?? dug?.p ?? null;
}

async function useBucketOn(bot: any, item: string, at: Vec3): Promise<boolean> {
  const it = bot.inventory.items().find((i: any) => i.name === item);
  if (!it) return false;
  await bot.equip(it, 'hand');
  await bot.lookAt(at, true);
  bot.activateItem();
  await sleep(350);
  return true;
}

async function waitForNoReflex(ctx: SkillContext, maxWaitMs = 4000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (body.reflexActive && !ctx.signal.aborted && Date.now() < deadline) {
    await sleep(100);
  }
}

async function reclaimWaterBucket(bot: any): Promise<void> {
  if (count(bot, 'water_bucket')) return;
  const w = (bot.findBlocks({ matching: (b: any) => b.name === 'water' && (b.metadata ?? 0) === 0, maxDistance: 4, count: 4 }) as Vec3[])[0];
  if (w) await useBucketOn(bot, 'bucket', w.offset(0.5, 0.85, 0.5));
}

export interface CastResult {
  made: number;
  stop: 'done' | 'no_lava' | 'no_pit' | 'no_tools' | 'failed' | 'aborted';
  detail?: string;
}

/** Casts and mines obsidian until `want` more are held, or a step cannot be done. */
export async function castObsidian(ctx: SkillContext, want: number, evidence: string[]): Promise<CastResult> {
  const bot: any = ctx.bot;
  const start = count(bot, 'obsidian');
  const made = () => count(bot, 'obsidian') - start;
  let consecutiveCastFails = 0;
  for (let round = 0; made() < want && round < want * 3; round++) {
    if (ctx.signal.aborted) return { made: made(), stop: 'aborted' };
    if (!count(bot, 'water_bucket') || (!count(bot, 'bucket') && !count(bot, 'lava_bucket'))) return { made: made(), stop: 'no_tools', detail: 'needs a water bucket and an empty bucket' };
    if (!bot.inventory.items().some((i: any) => /^(diamond|netherite)_pickaxe$/.test(i.name))) return { made: made(), stop: 'no_tools', detail: 'needs a diamond pickaxe' };

    // 1. A bucket of lava.
    if (!count(bot, 'lava_bucket')) {
      await dropJunk(bot, 2).catch(() => ({}));
      // Up to twelve sources, each aimed along a clear line (one aimed blind left the bucket empty on seed 7).
      const blockAt: FluidBlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
      const eye = () => bot.entity.position.offset(0, 1.62, 0);
      const sources = findLavaSources(bot, 64).slice(0, 12);
      if (!sources.length) return { made: made(), stop: 'no_lava' };
      let src: Vec3 | null = null;
      let noStand = 0;
      let unreachable = 0;
      let noLos = 0;
      let missed = 0;
      for (const cand of sources) {
        if (ctx.signal.aborted) return { made: made(), stop: 'aborted' };
        const centre = cand.offset(0.5, 0.9, 0.5);
        // To a safe stand beside it, never "near" the lava itself: a path to within 2 blocks of a source ran the bot
        // into the pool on seed 20261109 ("tried to swim in lava").
        const stand = lavaStand(bot, cand);
        if (!stand) {
          noStand++;
          evidence.push(`no safe place to stand by the lava at ${cand}`);
          continue;
        }
        await goTo(ctx, new goals.GoalBlock(stand.x, stand.y, stand.z), () => bot.entity.position.distanceTo(stand.offset(0.5, 0, 0.5)), 15000, true);
        if (eye().distanceTo(centre) > 4.4 && stand.distanceTo(bot.entity.position) > 4.5 && !ctx.signal.aborted) {
          const steps = Math.min(96, Math.ceil(stand.distanceTo(bot.entity.position) * 2) + 8);
          await tunnelToward(ctx, { x: stand.x, y: stand.y, z: stand.z }, 2, steps);
          if (eye().distanceTo(centre) > 4.4 && !ctx.signal.aborted) {
            await goTo(ctx, new goals.GoalBlock(stand.x, stand.y, stand.z), () => bot.entity.position.distanceTo(stand.offset(0.5, 0, 0.5)), 15000, true);
          }
        }
        if (eye().distanceTo(centre) > 4.4) {
          unreachable++;
          evidence.push(`could not get within reach of the lava at ${cand}`);
          continue;
        }
        let aim = fluidAimPoint(blockAt, eye(), cand, 'lava');
        if (!aim) {
          // Rock over it: open the block above it, then look again.
          const over = bot.blockAt(cand.offset(0, 1, 0)) as any;
          if (over && over.boundingBox === 'block' && !/bedrock|obsidian/.test(over.name) && eye().distanceTo(cand.offset(0.5, 1.5, 0.5)) < 4.4) {
            try {
              await equipFastest(bot, over);
              await bot.dig(over, true);
            } catch {
              // try the next source
            }
            aim = fluidAimPoint(blockAt, eye(), cand, 'lava');
          }
        }
        if (!aim) {
          noLos++;
          evidence.push(`no clear line to the lava at ${cand}`);
          continue;
        }
        await useBucketOn(bot, 'bucket', aim);
        if (count(bot, 'lava_bucket')) {
          src = cand;
          break;
        }
        missed++;
        evidence.push(`used the bucket on the lava at ${cand} but got no lava`);
      }
      if (!src) return { made: made(), stop: 'failed', detail: `no lava came of ${sources.length} source(s) (noStand=${noStand}, unreachable=${unreachable}, noLos=${noLos}, missed=${missed})` };
      evidence.push(`filled a bucket with lava at ${src}`);
      // Well away from the lava before working: the poured water spreads several blocks before it is taken back, and
      // 5 blocks off it ran into the pool and hardened it.
      const away = bot.entity.position.minus(src);
      const n = Math.hypot(away.x, away.z) || 1;
      await goTo(ctx, new goals.GoalNear(Math.floor(src.x + (away.x / n) * WORK_FROM_LAVA), Math.floor(bot.entity.position.y), Math.floor(src.z + (away.z / n) * WORK_FROM_LAVA), 2), () => 0, 10000, true);
    }

    if (!bot.inventory.items().some((i: any) => /^(diamond|netherite)_pickaxe$/.test(i.name))) {
      return { made: made(), stop: 'no_tools', detail: 'needs a diamond pickaxe' };
    }

    // 2. A pit: dig a solid block beside the bot whose sides and floor hold.
    let pit = findPitCell(bot) ?? (await buildPitCell(ctx, evidence));
    // None here: move a few blocks and look again (seed 42 cast six, then stood where no cell beside it would do).
    for (let moves = 0; !pit && moves < 4 && !ctx.signal.aborted; moves++) {
      const [dx, dz] = [[4, 0], [-4, 0], [0, 4], [0, -4]][moves];
      const me = bot.entity.position;
      await goTo(ctx, new goals.GoalNear(Math.floor(me.x) + dx, Math.floor(me.y), Math.floor(me.z) + dz, 1), () => 0, 6000, true);
      pit = findPitCell(bot) ?? (await buildPitCell(ctx, evidence));
    }
    // Inside a narrow underground tunnel, adjacent floor cells have solid wall blocks at head height; clear headroom over one.
    if (!pit && !ctx.signal.aborted) {
      const feetNow = bot.entity.position.floored();
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const cand = feetNow.offset(dx, -1, dz);
        const cb = bot.blockAt(cand);
        if (!isSolid(cb) || FLAMMABLE.test(cb.name) || /obsidian|bedrock|chest|furnace/.test(cb.name)) continue;
        if (!isSolid(bot.blockAt(cand.offset(0, -1, 0)))) continue;
        const head1 = bot.blockAt(cand.offset(0, 1, 0));
        const head2 = bot.blockAt(cand.offset(0, 2, 0));
        const clearable = (b: any) => !b || AIR_LIKE.test(b.name) || (isSolid(b) && !/obsidian|bedrock|chest|furnace/.test(b.name));
        if (!clearable(head1) || !clearable(head2)) continue;
        try {
          if (head1 && isSolid(head1)) {
            await equipFastest(bot, head1);
            await bot.dig(head1, true);
          }
          if (head2 && isSolid(head2)) {
            await equipFastest(bot, head2);
            await bot.dig(head2, true);
          }
        } catch {
          continue;
        }
        pit = findPitCell(bot) ?? (await buildPitCell(ctx, evidence));
        if (pit) break;
      }
    }
    if (!pit) return { made: made(), stop: 'no_pit', detail: 'no solid ground beside the bot to dig a pit in' };
    const pitBlock = bot.blockAt(pit);
    try {
      await equipFastest(bot, pitBlock);
      await bot.dig(pitBlock, true);
    } catch (err) {
      return { made: made(), stop: 'failed', detail: `could not dig the pit at ${pit}: ${(err as Error).message}` };
    }

    // 3. Lava into the pit: aim at the top of its floor (after any active lava/fire reflex settles).
    await waitForNoReflex(ctx);
    // Aim at the top of the pit's floor; a pour that missed (the bucket still full) aims again at other points of it,
    // and the pit is watched a while before it is judged (seed 42's first pour was judged empty after 300 ms).
    const pitHasLava = () => Boolean(bot.blockAt(pit)?.name?.includes('lava'));
    const pour = async () => {
      for (const aim of [[0.5, 0.05, 0.5], [0.3, 0.05, 0.3], [0.7, 0.05, 0.7], [0.5, 0.05, 0.25], [0.5, 0.05, 0.75]]) {
        if (!count(bot, 'lava_bucket') || pitHasLava()) break;
        await useBucketOn(bot, 'lava_bucket', pit.offset(aim[0], aim[1], aim[2]));
        for (let t = 0; t < 6 && !pitHasLava(); t++) await sleep(250);
      }
    };
    await pour();
    // Poured into the wrong cell (seed 20261109 emptied its bucket beside the pit and the casting stopped there): take
    // that lava back up and pour again, twice at most.
    for (let again = 0; again < 2 && !pitHasLava() && !count(bot, 'lava_bucket') && !ctx.signal.aborted; again++) {
      const stray = (bot.findBlocks({ matching: (b: any) => b.name === 'lava' && (b.metadata ?? 0) === 0, maxDistance: 5, count: 8 }) as Vec3[]).sort((a, b) => a.distanceTo(pit) - b.distanceTo(pit))[0];
      const aim = stray ? fluidAimPoint((x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any, bot.entity.position.offset(0, 1.62, 0), stray, 'lava') : null;
      if (!stray || !aim) break;
      await useBucketOn(bot, 'bucket', aim);
      evidence.push(`the pour went to ${stray} instead of the pit; ${count(bot, 'lava_bucket') ? 'took it back' : 'could not take it back'}`);
      await pour();
    }
    if (!pitHasLava()) return { made: made(), stop: 'failed', detail: `the lava did not go into the pit at ${pit}${count(bot, 'lava_bucket') ? ' (the bucket is still full)' : ' (the bucket was emptied elsewhere)'}` };

    // 4. Water on the ground beside the pit (the side away from the bot): try valid sides until the lava hardens.
    const me = bot.entity.position;
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => pit.offset(dx, 0, dz)).sort((a, b) => b.distanceTo(me) - a.distanceTo(me));
    const filteredSides = sides.filter((c) => isSolid(bot.blockAt(c)) && AIR_LIKE.test(bot.blockAt(c.offset(0, 1, 0))?.name ?? ''));
    const candidateSides = filteredSides.length ? filteredSides : sides.slice(0, 2);
    let hardened = bot.blockAt(pit)?.name === 'obsidian';
    for (const side of candidateSides) {
      if (hardened || ctx.signal.aborted) break;
      await waitForNoReflex(ctx);
      await reclaimWaterBucket(bot);
      if (!count(bot, 'water_bucket')) break;
      await useBucketOn(bot, 'water_bucket', side.offset(0.5, 1.0, 0.5));
      // Water runs a block every quarter second: the lava beside it hardens quickly; take the water back before it spreads.
      for (let i = 0; i < 8 && bot.blockAt(pit)?.name !== 'obsidian'; i++) await sleep(150);
      hardened = bot.blockAt(pit)?.name === 'obsidian';
      // Take the water back (its source sits on top of that side block).
      await useBucketOn(bot, 'bucket', side.offset(0.5, 1.85, 0.5));
      await reclaimWaterBucket(bot);
    }
    if (!hardened) {
      consecutiveCastFails++;
      evidence.push(`water did not harden the pit at ${pit} (attempt ${consecutiveCastFails}/3)`);
      if (consecutiveCastFails < 3 && round + 1 < want * 3 && !ctx.signal.aborted) {
        const [ox, oz] = [[3, 0], [-3, 0], [0, 3], [0, -3]][consecutiveCastFails % 4];
        await goTo(ctx, new goals.GoalNear(Math.floor(bot.entity.position.x) + ox, Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z) + oz, 1), () => 0, 5000, true).catch(() => undefined);
        continue;
      }
      return { made: made(), stop: 'failed', detail: `the water did not turn the lava in the pit at ${pit} to obsidian` };
    }
    consecutiveCastFails = 0;
    evidence.push(`cast obsidian at ${pit}`);

    // 5. Mine it and pick it up.
    const beforeMine = count(bot, 'obsidian');
    const pick = bot.inventory.items().find((i: any) => /^(netherite|diamond)_pickaxe$/.test(i.name));
    // Up to three tries, waiting out a reflex between them: a fight or a flee aborted the dig on seed 7 ("Digging
    // aborted") and the whole stage stopped with the obsidian still in the pit.
    let mined = false;
    let lastErr = '';
    // Eight: cave spiders from a spawner broke into every 9 s dig with a 15 s fight, three tries in a row (seed 7 again).
    for (let attempt = 0; attempt < 8 && !mined && !ctx.signal.aborted; attempt++) {
      if (body.reflexActive) await body.waitForRelease(ctx.signal);
      const block = bot.blockAt(pit);
      if (block?.name !== 'obsidian') {
        mined = true;
        break;
      }
      if (bot.entity.position.offset(0, 1.62, 0).distanceTo(pit.offset(0.5, 0.5, 0.5)) > 4.4) {
        await goTo(ctx, new goals.GoalNear(pit.x, pit.y + 1, pit.z, 2), () => bot.entity.position.distanceTo(pit), 8000, true);
      }
      const tool = bot.inventory.items().find((i: any) => /^(netherite|diamond)_pickaxe$/.test(i.name));
      if (!tool) return { made: made(), stop: 'no_tools', detail: 'needs a diamond pickaxe to mine obsidian' };
      await bot.equip(tool, 'hand').catch(() => undefined);
      try {
        await bot.dig(block, true);
        mined = true;
      } catch (err) {
        lastErr = (err as Error).message;
      }
    }
    if (!mined) return { made: made(), stop: 'failed', detail: `could not mine the obsidian at ${pit}: ${lastErr}` };
    // It drops onto the pit floor, a block below the feet and out of pickup reach from the rim: walk into the pit for it.
    await pickUpDrops(ctx, { radius: 4, around: pit.offset(0.5, 0.5, 0.5), wanted: (n) => n === 'obsidian', windowMs: 8000 }).catch(() => undefined);
    if (count(bot, 'obsidian') <= beforeMine) {
      await goTo(ctx, new goals.GoalBlock(pit.x, pit.y, pit.z), () => bot.entity.position.distanceTo(pit.offset(0.5, 0, 0.5)), 5000, false);
      await sleep(400);
    }
  }
  return { made: made(), stop: made() >= want ? 'done' : 'failed' };
}
