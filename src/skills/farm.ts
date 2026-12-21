import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { equipItem } from './equip.js';
import { pickUpDrops } from './collect_drops.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';
import { sleep, stripNs } from './world.js';
import { activateBlockWithTimeout, placeBlockWithTimeout } from '../utils/bot_timeout.js';

/**
 * farm: plant crops (tilling dirt/grass with a hoe if needed), harvest mature crops (and optionally replant),
 * or breed nearby animals.
 */

export const CROP_FOR_SEED: Record<string, { block: string; maxAge: number }> = {
  wheat_seeds: { block: 'wheat', maxAge: 7 },
  carrot: { block: 'carrots', maxAge: 7 },
  potato: { block: 'potatoes', maxAge: 7 },
  beetroot_seeds: { block: 'beetroots', maxAge: 3 },
  melon_seeds: { block: 'melon_stem', maxAge: 7 },
  pumpkin_seeds: { block: 'pumpkin_stem', maxAge: 7 },
};

export const SEED_FOR_CROP: Record<string, string> = Object.fromEntries(
  Object.entries(CROP_FOR_SEED).map(([seed, info]) => [info.block, seed])
);

export const BREED_ITEM: Record<string, string[]> = {
  cow: ['wheat'],
  mooshroom: ['wheat'],
  sheep: ['wheat'],
  goat: ['wheat'],
  pig: ['carrot', 'potato', 'beetroot'],
  chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds'],
  rabbit: ['carrot', 'golden_carrot', 'dandelion'],
};

const HOES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe'];

const Args = z.object({
  action: z.enum(['plant', 'harvest', 'breed']),
  crop: z.string().min(1).transform(stripNs).optional(),
  animal: z.string().min(1).transform(stripNs).optional(),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  z: z.number().int().optional(),
  radius: z.number().int().min(2).max(24).default(8),
  count: z.number().int().min(1).max(128).default(8),
  replant: z.boolean().default(true),
});
type FarmArgs = z.infer<typeof Args>;

export function isMatureCrop(block: any): boolean {
  if (!block?.name) return false;
  const seed = SEED_FOR_CROP[block.name];
  if (!seed) return false;
  const maxAge = CROP_FOR_SEED[seed].maxAge;
  const age = Number(block.getProperties?.()?.age ?? -1);
  return age >= maxAge;
}

function centerOf(bot: Bot, args: FarmArgs): Vec3 {
  return args.x !== undefined && args.y !== undefined && args.z !== undefined
    ? new Vec3(args.x, args.y, args.z)
    : bot.entity.position.floored();
}

function evaluate(bot: Bot, args: FarmArgs): Precondition {
  if (args.action === 'plant') {
    const seed = args.crop ?? Object.keys(CROP_FOR_SEED).find((s) => (bagCounts(bot)[s] ?? 0) > 0);
    if (!seed || !CROP_FOR_SEED[seed]) {
      return { ok: false, cause: 'invalid_args', message: 'Specify a valid crop seed (wheat_seeds, carrot, potato, beetroot_seeds).', fix: 'pass crop: "wheat_seeds"' };
    }
    if ((bagCounts(bot)[seed] ?? 0) < 1) {
      return { ok: false, cause: 'missing_item', message: `No ${seed} held to plant.`, fix: `get ${seed}` };
    }
    return { ok: true };
  }
  if (args.action === 'breed') {
    if (!args.animal || !BREED_ITEM[args.animal]) {
      return { ok: false, cause: 'invalid_args', message: `Cannot breed "${args.animal ?? ''}"; choose cow, sheep, pig, chicken, rabbit, goat or mooshroom.` };
    }
    const foods = BREED_ITEM[args.animal];
    const haveFood = foods.find((f) => (bagCounts(bot)[f] ?? 0) >= 2);
    if (!haveFood) {
      return { ok: false, cause: 'missing_item', message: `Breeding ${args.animal} needs at least 2 of ${foods.join(' or ')}.`, fix: `obtain 2 ${foods[0]}` };
    }
    return { ok: true };
  }
  return { ok: true };
}

export const farmSkill: SkillDefinition<FarmArgs> = {
  name: 'farm',
  summary:
    'farm {action: "plant"|"harvest"|"breed", crop?, animal?, x?, y?, z?, radius?=8, count?=8, replant?=true}: till & plant seeds, harvest mature crops (with optional replant), or breed passive farm animals.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const center = centerOf(bot, args);
    const evidence: string[] = [];

    if (args.action === 'plant') {
      const seed = args.crop ?? Object.keys(CROP_FOR_SEED).find((s) => (bagCounts(bot)[s] ?? 0) > 0)!;
      const hoe = HOES.find((h) => (bagCounts(bot)[h] ?? 0) > 0);
      let planted = 0;
      for (let dx = -args.radius; dx <= args.radius && planted < args.count && !ctx.signal.aborted; dx++) {
        for (let dz = -args.radius; dz <= args.radius && planted < args.count && !ctx.signal.aborted; dz++) {
          for (let dy = -2; dy <= 2 && planted < args.count; dy++) {
            if ((bagCounts(bot)[seed] ?? 0) < 1) break;
            const soilPos = center.offset(dx, dy, dz);
            const soil = bot.blockAt(soilPos);
            const above = bot.blockAt(soilPos.offset(0, 1, 0));
            if (!soil || !above || above.name !== 'air') continue;
            const isFarmland = soil.name === 'farmland';
            const canTill = (soil.name === 'dirt' || soil.name === 'grass_block' || soil.name === 'dirt_path') && Boolean(hoe);
            if (!isFarmland && !canTill) continue;
            if (bot.entity.position.distanceTo(soilPos.offset(0.5, 1, 0.5)) > 3.8) {
              const t = await travel(ctx, soilPos.x, soilPos.y + 1, soilPos.z, 2);
              if (!t.ok) continue;
            }
            if (!isFarmland && hoe) {
              if (await equipItem(bot, hoe, 'hand')) continue;
              await activateBlockWithTimeout(bot, soil).catch(() => undefined);
              await sleep(150);
              if (bot.blockAt(soilPos)?.name !== 'farmland') continue;
            }
            if (await equipItem(bot, seed, 'hand')) continue;
            const liveSoil = bot.blockAt(soilPos);
            if (!liveSoil) continue;
            await placeBlockWithTimeout(bot, liveSoil, new Vec3(0, 1, 0)).catch(() => undefined);
            await sleep(150);
            if (bot.blockAt(soilPos.offset(0, 1, 0))?.name === CROP_FOR_SEED[seed].block) {
              planted++;
            }
          }
        }
      }
      evidence.push(`planted ${planted} ${seed}`);
      if (planted > 0) return { status: 'done', message: `Planted ${planted} ${seed}.`, evidence };
      return { status: 'failed', cause: 'not_found_nearby', message: `No suitable farmland or tillable soil with air above found within ${args.radius} blocks.`, fix: hoe ? 'move to open dirt/grass or farmland' : 'craft a hoe or stand near farmland', evidence };
    }

    if (args.action === 'harvest') {
      const wantBlock = args.crop ? (CROP_FOR_SEED[args.crop]?.block ?? args.crop) : null;
      const broken: { x: number; y: number; z: number; block: string }[] = [];
      for (let dx = -args.radius; dx <= args.radius && broken.length < args.count && !ctx.signal.aborted; dx++) {
        for (let dz = -args.radius; dz <= args.radius && broken.length < args.count && !ctx.signal.aborted; dz++) {
          for (let dy = -2; dy <= 2 && broken.length < args.count; dy++) {
            const p = center.offset(dx, dy, dz);
            const b = bot.blockAt(p);
            if (!b || !isMatureCrop(b)) continue;
            if (wantBlock && b.name !== wantBlock) continue;
            if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 3.8) {
              const t = await travel(ctx, p.x, p.y, p.z, 2);
              if (!t.ok) continue;
            }
            const cropName = b.name;
            try {
              await bot.dig(b, true);
            } catch {
              continue;
            }
            await sleep(100);
            broken.push({ x: p.x, y: p.y, z: p.z, block: cropName });
            await pickUpDrops(ctx, { radius: 4 });
            if (args.replant) {
              const seed = SEED_FOR_CROP[cropName];
              const soil = bot.blockAt(p.offset(0, -1, 0));
              if (seed && soil?.name === 'farmland' && (bagCounts(bot)[seed] ?? 0) > 0) {
                if (!(await equipItem(bot, seed, 'hand'))) {
                  await placeBlockWithTimeout(bot, soil, new Vec3(0, 1, 0)).catch(() => undefined);
                }
              }
            }
          }
        }
      }
      evidence.push(`harvested ${broken.length} mature crop(s)`);
      if (broken.length > 0) return { status: 'done', message: `Harvested ${broken.length} mature crop(s).`, evidence, worldDelta: { placed: [], broken } };
      return { status: 'failed', cause: 'not_found_nearby', message: `No mature crops found within ${args.radius} blocks.`, evidence };
    }

    // breed
    const animal = args.animal!;
    const food = BREED_ITEM[animal].find((f) => (bagCounts(bot)[f] ?? 0) >= 2)!;
    const countNear = () =>
      Object.values(bot.entities ?? {}).filter((e: any) => e?.position && e.isValid !== false && e.name === animal && e.position.distanceTo(center) <= args.radius + 8).length;
    const beforeCount = countNear();
    const adults = Object.values(bot.entities ?? {})
      .filter((e: any) => e?.position && e.isValid !== false && e.name === animal && e.position.distanceTo(center) <= args.radius)
      .sort((a: any, b: any) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
    if (adults.length < 2) {
      return { status: 'failed', cause: 'not_found_nearby', message: `Need at least 2 ${animal} within ${args.radius} blocks to breed (saw ${adults.length}).`, evidence };
    }
    let fed = 0;
    const maxFeed = Math.min(args.count * 2, adults.length, bagCounts(bot)[food] ?? 0);
    for (let i = 0; i < maxFeed && !ctx.signal.aborted; i++) {
      const mob: any = adults[i];
      if (!mob?.position || mob.isValid === false) continue;
      if (bot.entity.position.distanceTo(mob.position) > 3.2) {
        await travel(ctx, mob.position.x, mob.position.y, mob.position.z, 2);
      }
      if (await equipItem(bot, food, 'hand')) break;
      await bot.lookAt(mob.position.offset(0, 0.8, 0), true);
      await (bot as any).activateEntity(mob).catch(() => undefined);
      fed++;
      await sleep(250);
    }
    if (fed >= 2) {
      const until = Date.now() + 5000;
      while (Date.now() < until && !ctx.signal.aborted && countNear() <= beforeCount) {
        await sleep(250);
      }
    }
    const afterCount = countNear();
    evidence.push(`fed ${fed} ${animal} with ${food} (${beforeCount} -> ${afterCount})`);
    if (fed >= 2) return { status: 'done', message: `Fed ${fed} ${animal} with ${food} (${beforeCount} -> ${afterCount}).`, evidence };
    return { status: 'failed', cause: 'blocked', message: `Could only feed ${fed} ${animal} with ${food}.`, evidence };
  },
};
