import { z } from 'zod';
import { SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { eatSkill } from './eat.js';
import { sleep } from './world.js';

/**
 * rest: stay put and get health back before going on. Eats while the food bar is not full (health only comes back
 * with a nearly full bar) and waits, the reflexes dealing with anything that comes close, until health reaches
 * `health` or `maxSec` pass. Stage 3 on seed 7 ended on 5 health; stage 4 set out from its checkpoint like that and
 * died to the first lava pool on the way to the fortress.
 */

const Args = z.object({
  health: z.number().min(1).max(20).optional(),
  maxSec: z.number().int().min(5).max(600).optional(),
});
type RestArgs = z.infer<typeof Args>;

export const restSkill: SkillDefinition<RestArgs> = {
  name: 'rest',
  summary: 'rest {health?=18, maxSec?=150}: stay put, eating while the food bar is not full, until health is back to `health` (or the time runs out).',
  args: Args,
  check() {
    return { ok: true };
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const want = args.health ?? 18;
    const until = Date.now() + (args.maxSec ?? 150) * 1000;
    const evidence: string[] = [`health ${Math.round(bot.health ?? 0)}, food ${bot.food}`];
    let ate = 0;
    while ((bot.health ?? 20) < want && Date.now() < until) {
      if (ctx.signal.aborted) return { status: 'interrupted', cause: 'interrupted', message: 'Rest cancelled.', evidence };
      if ((bot.food ?? 20) < 20) {
        const e = await runSkill(eatSkill, ctx, {});
        if (e.status === 'done') ate++;
        else if ((bot.food ?? 20) < 18 && e.cause === 'missing_item') {
          evidence.push(`could not eat: ${e.message}`);
          break;
        }
      }
      await sleep(1000);
    }
    const h = Math.round(bot.health ?? 0);
    evidence.push(`now health ${h}, food ${bot.food}, ate ${ate}`);
    if (h >= want) return { status: 'done', message: `Rested to ${h} health (ate ${ate}).`, evidence };
    return { status: 'partial', cause: 'no_progress', message: `Rested only to ${h} health of ${want} (food ${bot.food}, ate ${ate}).`, evidence };
  },
};
