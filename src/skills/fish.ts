import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { equipItem } from './equip.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * fish: walk to water, equip a fishing_rod, cast and reel `count` times via `bot.fish()`,
 * and verify caught items in the inventory.
 */

const Args = z.object({
  count: z.number().int().min(1).max(32).default(1),
  timeoutSec: z.number().int().min(15).max(300).default(120),
});
type FishArgs = z.infer<typeof Args>;

function findWaterSpot(bot: Bot): Vec3 | null {
  const id = (bot.registry as any).blocksByName?.water?.id;
  if (id === undefined) return null;
  return bot.findBlock({ matching: id, maxDistance: 24, useExtraInfo: (b: any) => bot.blockAt(b.position.offset(0, 1, 0))?.name === 'air' })?.position ?? null;
}

/** Items gained between two inventory counts (a catch shows up as a gain; a rod's wear does not). */
export function inventoryGain(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [item, n] of Object.entries(after)) if (n > (before[item] ?? 0)) out[item] = n - (before[item] ?? 0);
  return out;
}

const total = (m: Record<string, number>) => Object.values(m).reduce((a, n) => a + n, 0);

function evaluate(bot: Bot): Precondition {
  if ((bagCounts(bot).fishing_rod ?? 0) < 1) {
    return { ok: false, cause: 'missing_item', message: 'Need a fishing_rod to fish.', fix: 'craft a fishing_rod (3 sticks + 2 string)' };
  }
  if (!findWaterSpot(bot)) {
    return { ok: false, cause: 'not_found_nearby', message: 'No open water within 24 blocks to fish in.', fix: 'explore_for {target: "water"}' };
  }
  return { ok: true };
}

export const fishSkill: SkillDefinition<FishArgs> = {
  name: 'fish',
  summary: 'fish {count?=1, timeoutSec?=120}: walk to nearby open water, cast a fishing_rod and reel in `count` catches.',
  args: Args,
  check(ctx) {
    return evaluate(ctx.bot);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot: any = ctx.bot;
    const pre = evaluate(bot);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const water = findWaterSpot(bot)!;
    const evidence: string[] = [`water at ${water.x} ${water.y} ${water.z}`];
    if (bot.entity.position.distanceTo(water.offset(0.5, 1, 0.5)) > 4.5) {
      const t = await travel(ctx, water.x, water.y + 1, water.z, 3);
      if (!t.ok) return { status: 'failed', cause: t.cause ?? 'unreachable', message: `Could not reach water: ${t.message}`, evidence };
    }
    const err = await equipItem(bot, 'fishing_rod', 'hand');
    if (err) return { status: 'failed', cause: 'missing_item', message: err, evidence };

    const before = bagCounts(bot);
    const deadline = Date.now() + args.timeoutSec * 1000;
    let catches = 0;
    // A reel-in counts only when something reached the inventory: bot.fish() also resolves on an empty reel.
    for (let cast = 0; catches < args.count && cast < args.count * 3 && Date.now() < deadline && !ctx.signal.aborted; cast++) {
      await bot.lookAt(water.offset(0.5, 0.5, 0.5), true);
      const castBefore = bagCounts(bot);
      try {
        await Promise.race([
          bot.fish(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('cast timed out')), Math.max(5000, deadline - Date.now()))),
        ]);
      } catch (e) {
        evidence.push(`cast ${cast + 1} ended: ${(e as Error).message}`);
        break;
      }
      let got = {};
      for (let t = 0; t < 1500 && !total(got); t += 100) {
        await sleep(100);
        got = inventoryGain(castBefore, bagCounts(bot));
      }
      if (total(got)) catches++;
      else evidence.push(`cast ${cast + 1} reeled in nothing`);
    }
    const after = bagCounts(bot);
    const gained: string[] = [];
    for (const [item, count] of Object.entries(after)) {
      const d = count - (before[item] ?? 0);
      if (d > 0) gained.push(`${d} ${item}`);
    }
    evidence.push(`catches: ${catches}, gained: ${gained.join(', ') || 'none'}`);
    if (catches >= args.count) return { status: 'done', message: `Fished ${catches} time(s); caught ${gained.join(', ') || 'items'}.`, evidence };
    if (catches > 0) return { status: 'partial', cause: 'no_progress', message: `Fished ${catches} of ${args.count} time(s); caught ${gained.join(', ') || 'items'}.`, evidence };
    return { status: 'failed', cause: 'no_progress', message: 'Fishing timed out without a catch.', evidence };
  },
};
