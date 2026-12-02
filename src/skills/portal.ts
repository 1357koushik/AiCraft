import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { equipItem } from './equip.js';
import { travel } from './go_to.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * portal: build and light a Nether portal (4x5 minimum-10 obsidian frame, verified by live `nether_portal`
 * blocks), enter a Nether portal, activate an End portal (filling empty `end_portal_frame` eyes), or enter
 * the End portal—always verifying the real world block state or dimension change.
 */

const Args = z.object({
  action: z.enum(['build_nether', 'enter_nether', 'activate_end', 'enter_end']),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  z: z.number().int().optional(),
});
type PortalArgs = z.infer<typeof Args>;

const SCAFFOLDS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'stone', 'oak_planks', 'spruce_planks', 'birch_planks', 'sand', 'gravel'];

function findScaffold(bot: Bot): string | null {
  const bag = bagCounts(bot);
  return SCAFFOLDS.find((n) => (bag[n] ?? 0) >= 3) ?? null;
}

/** Minimum 10-obsidian 4x5 Nether portal frame (2x3 interior air) along X at base `(x, y, z)`. */
export function netherPortalFrame(base: { x: number; y: number; z: number }): Array<{ x: number; y: number; z: number; block: string }> {
  const { x, y, z } = base;
  return [
    // bottom row (2)
    { x: x + 1, y, z, block: 'obsidian' },
    { x: x + 2, y, z, block: 'obsidian' },
    // left pillar (3)
    { x, y: y + 1, z, block: 'obsidian' },
    { x, y: y + 2, z, block: 'obsidian' },
    { x, y: y + 3, z, block: 'obsidian' },
    // right pillar (3)
    { x: x + 3, y: y + 1, z, block: 'obsidian' },
    { x: x + 3, y: y + 2, z, block: 'obsidian' },
    { x: x + 3, y: y + 3, z, block: 'obsidian' },
    // top row (2)
    { x: x + 1, y: y + 4, z, block: 'obsidian' },
    { x: x + 2, y: y + 4, z, block: 'obsidian' },
  ];
}

function portalPlanWithSupports(base: { x: number; y: number; z: number }, obsidianCount: number, scaffold: string | null): Array<{ x: number; y: number; z: number; block: string }> {
  const { x, y, z } = base;
  const cornerBlock = obsidianCount >= 14 ? 'obsidian' : scaffold!;
  return [
    { x, y, z, block: cornerBlock },
    { x: x + 1, y, z, block: 'obsidian' },
    { x: x + 2, y, z, block: 'obsidian' },
    { x: x + 3, y, z, block: cornerBlock },
    { x, y: y + 1, z, block: 'obsidian' },
    { x, y: y + 2, z, block: 'obsidian' },
    { x, y: y + 3, z, block: 'obsidian' },
    { x: x + 3, y: y + 1, z, block: 'obsidian' },
    { x: x + 3, y: y + 2, z, block: 'obsidian' },
    { x: x + 3, y: y + 3, z, block: 'obsidian' },
    { x, y: y + 4, z, block: cornerBlock },
    { x: x + 1, y: y + 4, z, block: 'obsidian' },
    { x: x + 2, y: y + 4, z, block: 'obsidian' },
  ];
}

function findBlockNamed(bot: Bot, name: string, maxDistance = 32): any | null {
  const id = (bot.registry as any).blocksByName?.[name]?.id;
  if (id === undefined) return null;
  return bot.findBlock({ matching: id, maxDistance }) ?? null;
}

function evaluate(bot: Bot, args: PortalArgs): Precondition {
  const bag = bagCounts(bot);
  if (args.action === 'build_nether') {
    if ((bag.obsidian ?? 0) < 10) return { ok: false, cause: 'missing_item', message: `Need 10 obsidian to build a Nether portal (have ${bag.obsidian ?? 0}).`, fix: 'obtain obsidian' };
    if ((bag.obsidian ?? 0) < 14 && !findScaffold(bot)) {
      return { ok: false, cause: 'missing_item', message: 'Need 4 extra obsidian or 3 scaffold blocks (cobblestone/dirt) for portal corners.', fix: 'obtain 3 cobblestone' };
    }
    if ((bag.flint_and_steel ?? 0) < 1 && (bag.fire_charge ?? 0) < 1) {
      return { ok: false, cause: 'missing_item', message: 'Need flint_and_steel or fire_charge to light the portal.', fix: 'craft flint_and_steel' };
    }
    return { ok: true };
  }
  if (args.action === 'enter_nether') {
    if (!findBlockNamed(bot, 'nether_portal', 48)) {
      return { ok: false, cause: 'not_found_nearby', message: 'No lit nether_portal within 48 blocks.', fix: 'build_nether first or walk closer' };
    }
    return { ok: true };
  }
  if (args.action === 'activate_end') {
    if (!findBlockNamed(bot, 'end_portal_frame', 32)) {
      return { ok: false, cause: 'not_found_nearby', message: 'No end_portal_frame within 32 blocks.' };
    }
    return { ok: true };
  }
  if (!findBlockNamed(bot, 'end_portal', 32)) {
    return { ok: false, cause: 'not_found_nearby', message: 'No lit end_portal within 32 blocks.', fix: 'activate_end first' };
  }
  return { ok: true };
}

export const portalSkill: SkillDefinition<PortalArgs> = {
  name: 'portal',
  summary:
    'portal {action: "build_nether"|"enter_nether"|"activate_end"|"enter_end", x?, y?, z?}: build and light a Nether portal (10 obsidian + flint_and_steel), enter a Nether portal, fill End portal frames with ender_eye, or step into an End portal, verifying world blocks and dimension change.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];

    if (args.action === 'build_nether') {
      const me = bot.entity.position.floored();
      const base = { x: args.x ?? me.x + 2, y: args.y ?? me.y, z: args.z ?? me.z };
      const frame = portalPlanWithSupports(base, bagCounts(bot).obsidian ?? 0, findScaffold(bot));
      for (const b of frame) {
        if (bot.blockAt(new Vec3(b.x, b.y, b.z))?.name === b.block) continue;
        const r = await runSkill(placeSkill, ctx, { item: b.block, x: b.x, y: b.y, z: b.z });
        if (r.status !== 'done') {
          return { status: 'failed', cause: r.cause ?? 'blocked', message: `Could not place portal ${b.block} at ${b.x} ${b.y} ${b.z}: ${r.message}`, evidence };
        }
      }
      const igniter = (bagCounts(bot).flint_and_steel ?? 0) > 0 ? 'flint_and_steel' : 'fire_charge';
      const err = await equipItem(bot, igniter, 'hand');
      if (err) return { status: 'failed', cause: 'missing_item', message: err, evidence };
      const floorObs = bot.blockAt(new Vec3(base.x + 1, base.y, base.z));
      if (!floorObs) return { status: 'failed', cause: 'blocked', message: 'Portal base obsidian missing.', evidence };
      if (bot.entity.position.distanceTo(floorObs.position.offset(0.5, 1, 0.5)) > 4) {
        await travel(ctx, floorObs.position.x, floorObs.position.y + 1, floorObs.position.z, 2);
      }
      await bot.lookAt(floorObs.position.offset(0.5, 1, 0.5), true);
      await bot.activateBlock(floorObs).catch(() => undefined);
      await sleep(350);
      const lit = bot.blockAt(new Vec3(base.x + 1, base.y + 1, base.z))?.name === 'nether_portal';
      evidence.push(`portal interior at ${base.x + 1} ${base.y + 1} ${base.z}: ${bot.blockAt(new Vec3(base.x + 1, base.y + 1, base.z))?.name}`);
      if (lit) return { status: 'done', message: `Built and lit Nether portal at ${base.x} ${base.y} ${base.z}.`, evidence };
      return { status: 'failed', cause: 'blocked', message: 'Placed obsidian frame, but lighting did not produce nether_portal blocks (check interior obstructions).', evidence };
    }

    if (args.action === 'activate_end') {
      const id = (bot.registry as any).blocksByName?.end_portal_frame?.id;
      const frames: Vec3[] = bot.findBlocks({ matching: id, maxDistance: 32, count: 24 });
      let filled = 0;
      for (const p of frames) {
        if (ctx.signal.aborted) break;
        const b = bot.blockAt(p);
        if (!b || b.getProperties?.()?.eye === true) continue;
        if ((bagCounts(bot).ender_eye ?? 0) < 1) {
          return { status: filled > 0 ? 'partial' : 'failed', cause: 'missing_item', message: `Ran out of ender_eye after filling ${filled} frame(s).`, evidence };
        }
        await travel(ctx, p.x, p.y + 1, p.z, 2.5);
        if (await equipItem(bot, 'ender_eye', 'hand')) break;
        await bot.activateBlock(b).catch(() => undefined);
        await sleep(200);
        if (bot.blockAt(p)?.getProperties?.()?.eye === true) filled++;
      }
      const portalBlock = findBlockNamed(bot, 'end_portal', 32);
      evidence.push(`filled ${filled} frame(s); end_portal=${Boolean(portalBlock)}`);
      if (portalBlock) return { status: 'done', message: `Activated End portal (filled ${filled} frame(s)).`, evidence };
      return { status: filled > 0 ? 'partial' : 'failed', cause: 'blocked', message: `Filled ${filled} frame(s), but the End portal is not lit yet.`, evidence };
    }

    // enter_nether or enter_end
    const blockName = args.action === 'enter_nether' ? 'nether_portal' : 'end_portal';
    const startDim = String(bot.game?.dimension ?? '');
    const portal = findBlockNamed(bot, blockName, 48)!;
    const targetDim = args.action === 'enter_end' ? 'the_end' : startDim.includes('the_nether') ? 'overworld' : 'the_nether';
    await travel(ctx, portal.position.x, portal.position.y, portal.position.z, 0.5);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !ctx.signal.aborted && String(bot.game?.dimension ?? '') === startDim) {
      await sleep(250);
    }
    const endDim = String(bot.game?.dimension ?? '');
    evidence.push(`dimension ${startDim} -> ${endDim}`);
    if (endDim && endDim !== startDim) {
      return { status: 'done', message: `Entered ${blockName}: now in ${endDim}.`, evidence };
    }
    return { status: 'failed', cause: 'no_progress', message: `Stood at ${blockName}, but dimension stayed ${startDim ?? 'unknown'} (wanted ${targetDim}).`, evidence };
  },
};
