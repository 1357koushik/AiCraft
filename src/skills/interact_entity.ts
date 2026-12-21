import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { equipItem } from './equip.js';
import { pickUpDrops } from './collect_drops.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';
import { sleep, stripNs } from './world.js';
import { mountWithTimeout } from '../utils/bot_timeout.js';

/** Watches for the server saying `entityId` is now leashed to the bot (attach_entity names the holder). */
export function watchLeash(bot: Bot, entityId: number): { attached: () => boolean; stop: () => void } {
  let attached = false;
  const client: any = (bot as any)._client;
  const on = (p: any) => {
    if (Number(p?.entityId) === entityId && Number(p?.vehicleId) === bot.entity?.id) attached = true;
  };
  client?.on?.('attach_entity', on);
  return { attached: () => attached, stop: () => client?.removeListener?.('attach_entity', on) };
}

/** A leash took only when the server attached the mob to the bot and a lead left the inventory. */
export function leashConfirmed(o: { attached: boolean; leadsBefore: number; leadsAfter: number }): boolean {
  return o.attached && o.leadsAfter < o.leadsBefore;
}

/** A stable text of an entity's metadata, to see whether using an item on it changed anything. */
export function metadataKey(e: any): string {
  try {
    return JSON.stringify(e?.metadata ?? [], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return '';
  }
}

/** Using an item on a mob worked when the item was used up or the mob's metadata changed (dyed, saddled, named...). */
export function useItemChanged(o: { heldBefore: number; heldAfter: number; metaBefore: string; metaAfter: string }): boolean {
  return o.heldAfter < o.heldBefore || o.metaAfter !== o.metaBefore;
}

/**
 * interact_entity: right-click / use an item on a nearby entity:
 * villager trading, taming wolves/cats/horses, mounting/dismounting (1.21.6 sneak-dismount),
 * shearing sheep, milking cows/goats, leashing, or using a held item on an entity.
 */

const ACTIONS = ['trade', 'tame', 'mount', 'dismount', 'shear', 'milk', 'leash', 'use_item'] as const;
const Args = z.object({
  action: z.enum(ACTIONS),
  entity: z.string().min(1).transform(stripNs).optional(),
  output: z.string().min(1).transform(stripNs).optional(),
  item: z.string().min(1).transform(stripNs).optional(),
  count: z.number().int().min(1).max(64).default(1),
  tradeIndex: z.number().int().min(0).max(32).optional(),
});
type InteractEntityArgs = z.infer<typeof Args>;

export const TAME_FOOD: Record<string, string[]> = {
  wolf: ['bone'],
  cat: ['cod', 'salmon'],
  ocelot: ['cod', 'salmon'],
  parrot: ['wheat_seeds', 'melon_seeds', 'pumpkin_seeds', 'beetroot_seeds'],
};

const RIDEABLE = new Set(['horse', 'donkey', 'mule', 'camel', 'strider', 'pig', 'boat', 'chest_boat', 'minecart']);

function findTarget(bot: Bot, args: InteractEntityArgs): any | null {
  const me = bot.entity?.position;
  if (!me) return null;
  const want = args.entity ?? (args.action === 'trade' ? 'villager' : args.action === 'shear' ? 'sheep' : args.action === 'milk' ? 'cow' : undefined);
  let best: any = null;
  let bestD = 32;
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === bot.entity || !e.position || (e as any).isValid === false) continue;
    const name = (e.name ?? '').replace(/^minecraft:/, '');
    if (want && name !== want) continue;
    if (args.action === 'tame' && !want && !TAME_FOOD[name] && !RIDEABLE.has(name)) continue;
    if (args.action === 'mount' && !want && !RIDEABLE.has(name) && !/_boat$|_raft$/.test(name)) continue;
    const d = e.position.distanceTo(me);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

function requiredTool(args: InteractEntityArgs): string | null {
  if (args.action === 'shear') return 'shears';
  if (args.action === 'milk') return 'bucket';
  if (args.action === 'leash') return 'lead';
  if (args.action === 'use_item') return args.item ?? null;
  return null;
}

function evaluate(bot: Bot, args: InteractEntityArgs): Precondition {
  if (args.action === 'dismount') return { ok: true };
  const tool = requiredTool(args);
  if (tool && (bagCounts(bot)[tool] ?? 0) < 1) {
    return { ok: false, cause: 'missing_item', message: `${args.action} needs ${tool} in inventory.`, fix: `obtain ${tool}` };
  }
  if (args.action === 'tame') {
    const ent = findTarget(bot, args);
    if (!ent) return { ok: false, cause: 'not_found_nearby', message: `No ${args.entity ?? 'tameable mob'} within 32 blocks.` };
    const foods = TAME_FOOD[ent.name];
    if (foods && !foods.some((f) => (bagCounts(bot)[f] ?? 0) >= 1)) {
      return { ok: false, cause: 'missing_item', message: `Taming ${ent.name} needs ${foods.join(' or ')}.`, fix: `obtain ${foods[0]}` };
    }
    return { ok: true };
  }
  if (!findTarget(bot, args)) {
    return { ok: false, cause: 'not_found_nearby', message: `No matching ${args.entity ?? 'entity'} within 32 blocks.` };
  }
  return { ok: true };
}

export const interactEntitySkill: SkillDefinition<InteractEntityArgs> = {
  name: 'interact_entity',
  summary:
    'interact_entity {action: "trade"|"tame"|"mount"|"dismount"|"shear"|"milk"|"leash"|"use_item", entity?, output?, item?, count?=1, tradeIndex?}: trade with a villager, tame/mount/dismount/shear/milk/leash an animal, or use an item on an entity.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot: any = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];

    if (args.action === 'dismount') {
      if (!bot.vehicle) return { status: 'done', message: 'Already dismounted.', evidence };
      // In 1.21.6 Mineflayer's bot.dismount() sends jump instead of shift; sneaking dismounts cleanly.
      bot.setControlState('sneak', true);
      await sleep(200);
      bot.setControlState('sneak', false);
      await sleep(150);
      if (!bot.vehicle) return { status: 'done', message: 'Dismounted.', evidence };
      return { status: 'failed', cause: 'blocked', message: 'Could not dismount from vehicle.', evidence };
    }

    const target = findTarget(bot, args);
    if (!target) return { status: 'failed', cause: 'not_found_nearby', message: 'Target entity disappeared.', evidence };
    if (bot.entity.position.distanceTo(target.position) > 2.6) {
      const t = await travel(ctx, target.position.x, target.position.y, target.position.z, 1.8);
      if (!t.ok) return { status: 'failed', cause: t.cause ?? 'unreachable', message: `Could not reach ${target.name}: ${t.message}`, evidence };
    }

    // --- Villager trading ---
    if (args.action === 'trade') {
      let villager: any = null;
      try {
        villager = await bot.openVillager(target);
        const trades: any[] = villager.trades ?? [];
        if (!trades.length) {
          villager.close();
          return { status: 'failed', cause: 'blocked', message: 'This villager has no trades available.', evidence };
        }
        const isUnlocked = (tr: any) =>
          !tr.tradeDisabled &&
          !tr.disabled &&
          (tr.maximumNbTradeUses === undefined || tr.nbTradeUses === undefined || tr.maximumNbTradeUses - tr.nbTradeUses > 0);
        let idx = args.tradeIndex ?? -1;
        if (idx < 0 && args.output) {
          idx = trades.findIndex((tr: any) => tr.outputItem?.name?.replace(/^minecraft:/, '') === args.output && isUnlocked(tr));
        }
        if (idx < 0) idx = trades.findIndex((tr: any) => isUnlocked(tr));
        if (idx < 0 || !trades[idx]) {
          villager.close();
          return { status: 'failed', cause: 'not_found_nearby', message: `No matching unlocked trade${args.output ? ` for ${args.output}` : ''}.`, evidence };
        }
        const tr = trades[idx];
        const outName = tr.outputItem?.name?.replace(/^minecraft:/, '') ?? args.output ?? 'item';
        const beforeOut = bagCounts(bot)[outName] ?? 0;
        await bot.trade(villager, idx, args.count);
        await sleep(200);
        villager.close();
        villager = null;
        const gained = (bagCounts(bot)[outName] ?? 0) - beforeOut;
        evidence.push(`traded slot ${idx} for ${gained} ${outName}`);
        if (gained > 0) return { status: 'done', message: `Traded with ${target.name} for ${gained} ${outName}.`, evidence };
        return { status: 'failed', cause: 'missing_item', message: `Trade ${idx} produced 0 ${outName} (check payment items).`, evidence };
      } catch (err) {
        if (villager) try { villager.close(); } catch { /* ignore */ }
        return { status: 'failed', cause: 'server_rejected', message: `Trading failed: ${(err as Error).message}`, evidence };
      }
    }

    // --- Mount ---
    if (args.action === 'mount') {
      await mountWithTimeout(bot, target);
      await sleep(250);
      if (bot.vehicle) return { status: 'done', message: `Mounted ${target.name}.`, evidence };
      return { status: 'failed', cause: 'blocked', message: `Could not mount ${target.name}.`, evidence };
    }

    // --- Tame ---
    if (args.action === 'tame') {
      const foods = TAME_FOOD[target.name];
      if (!foods) {
        // Horse / donkey / mule: mount repeatedly until it stops bucking or 6 attempts pass.
        for (let i = 0; i < 6 && !ctx.signal.aborted; i++) {
          await mountWithTimeout(bot, target).catch(() => undefined);
          await sleep(800);
          if (bot.vehicle) return { status: 'done', message: `Mounted ${target.name} to tame.`, evidence };
        }
        return { status: 'partial', cause: 'no_progress', message: `Tried mounting ${target.name} 6 times.`, evidence };
      }
      const food = foods.find((f) => (bagCounts(bot)[f] ?? 0) > 0)!;
      const before = bagCounts(bot)[food] ?? 0;
      for (let i = 0; i < Math.min(args.count, before) && !ctx.signal.aborted; i++) {
        if (target.isValid === false) break;
        if (bot.entity.position.distanceTo(target.position) > 2.8) {
          await travel(ctx, target.position.x, target.position.y, target.position.z, 1.8);
        }
        if (await equipItem(bot, food, 'hand')) break;
        await bot.lookAt(target.position.offset(0, 0.6, 0), true);
        await bot.activateEntity(target).catch(() => undefined);
        await sleep(300);
      }
      const used = before - (bagCounts(bot)[food] ?? 0);
      evidence.push(`used ${used} ${food} on ${target.name}`);
      if (used > 0) return { status: 'done', message: `Fed ${used} ${food} to tame ${target.name}.`, evidence };
      return { status: 'failed', cause: 'blocked', message: `Could not tame ${target.name}.`, evidence };
    }

    // --- Shear, milk, leash, use_item ---
    const tool = requiredTool(args)!;
    const beforeBag = bagCounts(bot);
    const err = await equipItem(bot, tool, 'hand');
    if (err) return { status: 'failed', cause: 'missing_item', message: err, evidence };
    if (bot.entity.position.distanceTo(target.position) > 2.8) {
      await travel(ctx, target.position.x, target.position.y, target.position.z, 1.8);
    }
    const leash = args.action === 'leash' ? watchLeash(bot, target.id) : null;
    const metaBefore = metadataKey(target);
    await bot.lookAt(target.position.offset(0, (target.height ?? 1.2) * 0.6, 0), true);
    await bot.activateEntity(target).catch(() => undefined);
    await sleep(300);
    if (leash) {
      for (let t = 0; t < 1500 && !leash.attached(); t += 100) await sleep(100);
      leash.stop();
      const leadsBefore = beforeBag.lead ?? 0;
      const leadsAfter = bagCounts(bot).lead ?? 0;
      evidence.push(`attach_entity to the bot: ${leash.attached() ? 'yes' : 'no'}; leads ${leadsBefore} -> ${leadsAfter}`);
      if (!leashConfirmed({ attached: leash.attached(), leadsBefore, leadsAfter })) {
        return { status: 'failed', cause: 'blocked', message: `${target.name} was not leashed: ${leash.attached() ? 'no lead was used' : 'the server did not attach it to the bot'}.`, evidence };
      }
      return { status: 'done', message: `Leashed ${target.name}.`, evidence };
    }
    if (args.action === 'use_item') {
      for (let t = 0; t < 600 && !useItemChanged({ heldBefore: beforeBag[tool] ?? 0, heldAfter: bagCounts(bot)[tool] ?? 0, metaBefore, metaAfter: metadataKey(target) }); t += 100) await sleep(100);
      const heldAfter = bagCounts(bot)[tool] ?? 0;
      const changed = useItemChanged({ heldBefore: beforeBag[tool] ?? 0, heldAfter, metaBefore, metaAfter: metadataKey(target) });
      evidence.push(`${tool} ${beforeBag[tool] ?? 0} -> ${heldAfter}; ${target.name} metadata ${metadataKey(target) !== metaBefore ? 'changed' : 'unchanged'}`);
      if (!changed) return { status: 'failed', cause: 'blocked', message: `Using ${tool} on ${target.name} changed nothing (the item was not used and the mob is the same).`, evidence };
      return { status: 'done', message: `Used ${tool} on ${target.name}.`, evidence };
    }
    if (args.action === 'shear') {
      await pickUpDrops(ctx, { radius: 5 });
      const afterShear = bagCounts(bot);
      const woolGained = Object.entries(afterShear).reduce((acc, [k, v]) => (/_wool$/.test(k) ? acc + Math.max(0, v - (beforeBag[k] ?? 0)) : acc), 0);
      if (woolGained <= 0) {
        return { status: 'failed', cause: 'blocked', message: `Shearing ${target.name} yielded no wool.`, evidence };
      }
      evidence.push(`gained ${woolGained} wool`);
    }
    const afterBag = bagCounts(bot);
    const gainedMilk = (afterBag.milk_bucket ?? 0) - (beforeBag.milk_bucket ?? 0);
    if (args.action === 'milk' && gainedMilk <= 0) {
      return { status: 'failed', cause: 'blocked', message: `Milking ${target.name} gave no milk_bucket.`, evidence };
    }
    return { status: 'done', message: `Performed ${args.action} on ${target.name}.`, evidence };
  },
};
