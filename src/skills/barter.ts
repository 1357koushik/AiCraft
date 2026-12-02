import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { dropReliably, withInventoryLock } from '../actions/reliable_craft.js';
import { pickUpDrops } from './collect_drops.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * barter: toss `gold_ingot`s to a nearby adult `piglin` (never `piglin_brute`), wait for the piglin to
 * finish inspecting and drop its barter output, pick up the drops, and report what was gained.
 */

const Args = z.object({
  count: z.number().int().min(1).max(32).default(1),
});
type BarterArgs = z.infer<typeof Args>;

function nearestPiglin(bot: Bot): any | null {
  const me = bot.entity?.position;
  if (!me) return null;
  let best: any = null;
  let bestD = 32;
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || !e.position || (e as any).isValid === false || e.name !== 'piglin') continue;
    const d = e.position.distanceTo(me);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

function evaluate(bot: Bot, args: BarterArgs): Precondition {
  if ((bagCounts(bot).gold_ingot ?? 0) < args.count) {
    return { ok: false, cause: 'missing_item', message: `Need ${args.count} gold_ingot to barter (have ${bagCounts(bot).gold_ingot ?? 0}).`, fix: 'obtain gold_ingot' };
  }
  if (!nearestPiglin(bot)) {
    return { ok: false, cause: 'not_found_nearby', message: 'No adult piglin within 32 blocks.' };
  }
  return { ok: true };
}

export const barterSkill: SkillDefinition<BarterArgs> = {
  name: 'barter',
  summary: 'barter {count?=1}: toss `count` gold_ingot to a nearby piglin, wait for the barter drops, and collect them.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };

    const before = bagCounts(bot);
    const evidence: string[] = [];
    let tossed = 0;

    for (let i = 0; i < args.count && !ctx.signal.aborted; i++) {
      const piglin = nearestPiglin(bot);
      if (!piglin) break;
      if (bot.entity.position.distanceTo(piglin.position) > 3.5) {
        const t = await travel(ctx, piglin.position.x, piglin.position.y, piglin.position.z, 2);
        if (!t.ok) break;
      }
      await bot.lookAt(piglin.position.offset(0, 1.2, 0), true);
      const goldId = (bot.registry as any).itemsByName?.gold_ingot?.id;
      const dropped = goldId !== undefined
        ? await withInventoryLock(() => dropReliably(bot, goldId, 1, ctx.signal))
        : 0;
      if (dropped < 1) {
        evidence.push(goldId === undefined ? 'drop failed: gold_ingot not in registry' : 'drop failed: 0 dropped');
        break;
      }
      tossed++;
      // Piglins take ~1-2s to pick up tossed gold and inspect it for 6s before dropping barter loot.
      await sleep(8500);
      await pickUpDrops(ctx, { radius: 8 });
    }

    const after = bagCounts(bot);
    const gained: string[] = [];
    for (const [item, count] of Object.entries(after)) {
      if (item === 'gold_ingot') continue;
      const d = count - (before[item] ?? 0);
      if (d > 0) gained.push(`${d} ${item}`);
    }
    evidence.push(`tossed ${tossed} gold_ingot; gained ${gained.join(', ') || 'none'}`);
    if (tossed > 0 && gained.length > 0) {
      return { status: 'done', message: `Bartered ${tossed} gold_ingot and collected ${gained.join(', ')}.`, evidence };
    }
    if (tossed > 0) {
      return { status: 'partial', cause: 'no_progress', message: `Tossed ${tossed} gold_ingot, but no barter drops were collected.`, evidence };
    }
    return { status: 'failed', cause: 'blocked', message: 'Could not barter with piglin.', evidence };
  },
};
