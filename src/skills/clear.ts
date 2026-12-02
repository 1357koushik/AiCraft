import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { toolPlanFor } from '../knowledge/harvest.js';
import { withInventoryLock } from '../actions/reliable_craft.js';
import { Precondition, ProgressWatchdog, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { DIG_REACH, FACE_OFFSETS, GoalReachBlock, eyeDistance, goTo, isLiquid, posKey, sleep, stopOnAbort, stopPathfinder, stripNs } from './world.js';

/**
 * clear: dig all non-air blocks inside a 3D box (top-down so gravity blocks and footing stay safe),
 * protecting chests, beds and workstations unless `protectStations: false` is explicitly passed.
 */

const Coord3 = z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const Args = z.object({
  from: Coord3,
  to: Coord3,
  keepBlocks: z.array(z.string().min(1).transform(stripNs)).default([]),
  protectStations: z.boolean().default(true),
});
type ClearArgs = z.infer<typeof Args>;

const MAX_VOLUME = 4096;
const PROTECTED_STATIONS = new Set([
  'chest', 'trapped_chest', 'barrel', 'ender_chest', 'furnace', 'blast_furnace', 'smoker', 'crafting_table',
  'enchanting_table', 'brewing_stand', 'anvil', 'chipped_anvil', 'damaged_anvil', 'beacon', 'lectern',
  'loom', 'cartography_table', 'grindstone', 'smithing_table', 'stonecutter',
]);

export function isProtectedBlock(name: string, keepBlocks: ReadonlyArray<string>, protectStations: boolean): boolean {
  if (keepBlocks.includes(name)) return true;
  if (!protectStations) return false;
  if (PROTECTED_STATIONS.has(name)) return true;
  return /_bed$|_shulker_box$/.test(name);
}

const isAirOrFluid = (name: string) => /^(air|cave_air|void_air|water|flowing_water|lava|flowing_lava)$/.test(name);

function boxBounds(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }) {
  const lo = new Vec3(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.min(from.z, to.z));
  const hi = new Vec3(Math.max(from.x, to.x), Math.max(from.y, to.y), Math.max(from.z, to.z));
  const volume = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
  return { lo, hi, volume };
}

function chooseDigTool(bot: Bot, block: any): any | null {
  const reg = (bot.registry as any).blocksByName[block.name];
  const plan = toolPlanFor(block.name, Boolean(reg?.harvestTools));
  let best: any = null;
  let bestTime = Infinity;
  const consider = (item: any | null) => {
    try {
      const t = block.digTime(item ? item.type : null, false, false, false, [], {});
      if (t < bestTime) {
        bestTime = t;
        best = item;
      }
    } catch {
      // ignore
    }
  };
  if (!plan.requiresTool) consider(null);
  for (const it of bot.inventory.items()) {
    if (!/_(pickaxe|axe|shovel|hoe)$/.test(it.name)) continue;
    if (plan.requiresTool && !plan.workingTools.includes(it.name)) continue;
    consider(it);
  }
  return best;
}

function touchesLava(bot: Bot, pos: Vec3): boolean {
  for (const off of FACE_OFFSETS) {
    const n = bot.blockAt(pos.plus(off));
    if (!n || n.name === 'lava' || n.name === 'flowing_lava') return true;
  }
  return false;
}

function evaluate(bot: Bot, args: ClearArgs): Precondition {
  if (!(bot as any).pathfinder) return { ok: false, cause: 'unknown', message: 'The pathfinder is not available.' };
  const { lo, hi, volume } = boxBounds(args.from, args.to);
  if (volume > MAX_VOLUME) {
    return { ok: false, cause: 'invalid_args', message: `Region volume ${volume} exceeds ${MAX_VOLUME} blocks; split into smaller sections.`, fix: 'clear in sections of at most 4096 blocks' };
  }
  if (lo.y < -64 || hi.y > 320) return { ok: false, cause: 'invalid_args', message: 'Region coordinates are outside world height limits.' };
  const center = new Vec3((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, (lo.z + hi.z) / 2);
  if (!bot.blockAt(center)) return { ok: false, cause: 'unreachable', message: 'The target region is not loaded yet.', fix: 'walk closer first' };
  return { ok: true };
}

export const clearSkill: SkillDefinition<ClearArgs> = {
  name: 'clear',
  summary: 'clear {from: {x,y,z}, to: {x,y,z}, keepBlocks?: [...], protectStations?: true}: clear all blocks in a 3D box top-down (max 4096 blocks), protecting chests, beds and workstations by default.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const { lo, hi } = boxBounds(args.from, args.to);
    const evidence: string[] = [];
    const broken: { x: number; y: number; z: number; block: string }[] = [];
    const excluded = new Set<string>();
    const protectedSeen: string[] = [];
    let lavaSkipped = 0;

    const scanTargets = (): Vec3[] => {
      const out: Vec3[] = [];
      for (let y = hi.y; y >= lo.y; y--) {
        for (let x = lo.x; x <= hi.x; x++) {
          for (let z = lo.z; z <= hi.z; z++) {
            const p = new Vec3(x, y, z);
            if (excluded.has(posKey(p))) continue;
            const b = bot.blockAt(p);
            if (!b || isAirOrFluid(b.name) || b.name === 'bedrock') continue;
            if (isProtectedBlock(b.name, args.keepBlocks, args.protectStations)) {
              excluded.add(posKey(p));
              protectedSeen.push(`${b.name}@${x},${y},${z}`);
              continue;
            }
            out.push(p);
          }
        }
      }
      const me = bot.entity.position;
      // Top-down by y, nearest horizontally within the top-most remaining layer.
      return out.sort((a, b) => b.y - a.y || Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z));
    };

    const watchdog = new ProgressWatchdog(60000, 0, false);
    const dispose = stopOnAbort(ctx);
    try {
      while (!ctx.signal.aborted && !watchdog.stuck) {
        const targets = scanTargets();
        if (!targets.length) break;
        const target = targets[0];
        const key = posKey(target);
        if (touchesLava(bot, target)) {
          lavaSkipped++;
          excluded.add(key);
          continue;
        }
        const standBelow = bot.entity.position.floored();
        if (standBelow.x === target.x && standBelow.z === target.z && standBelow.y > target.y) {
          // Avoid digging directly beneath our feet; step aside first or pick next block in layer.
          const alt = targets.find((p) => p.y === target.y && (p.x !== standBelow.x || p.z !== standBelow.z));
          if (alt) {
            targets[0] = alt;
          }
        }
        const pick = targets[0];
        if (eyeDistance(bot, pick) > DIG_REACH) {
          const r = await goTo(ctx, new GoalReachBlock(pick), () => eyeDistance(bot, pick), 8000, true, 3000);
          if (ctx.signal.aborted) break;
          if (!r.ok || eyeDistance(bot, pick) > DIG_REACH) {
            excluded.add(posKey(pick));
            continue;
          }
        }
        const live = bot.blockAt(pick);
        if (!live || isAirOrFluid(live.name)) continue;
        const tool = chooseDigTool(bot, live);
        if (tool && bot.heldItem?.type !== tool.type) {
          await withInventoryLock(() => bot.equip(tool, 'hand')).catch(() => undefined);
        }
        try {
          await bot.dig(live, true);
        } catch {
          excluded.add(posKey(pick));
          continue;
        }
        await sleep(40);
        const after = bot.blockAt(pick);
        if (!after || isAirOrFluid(after.name)) {
          broken.push({ x: pick.x, y: pick.y, z: pick.z, block: live.name });
          watchdog.report(broken.length);
        } else {
          excluded.add(posKey(pick));
        }
      }
    } finally {
      dispose();
      stopPathfinder(bot);
    }

    const remaining = scanTargets();
    if (protectedSeen.length) evidence.push(`protected ${protectedSeen.length} block(s): ${protectedSeen.slice(0, 4).join(', ')}`);
    if (lavaSkipped) evidence.push(`skipped ${lavaSkipped} block(s) touching lava`);
    evidence.push(`cleared ${broken.length} block(s), ${remaining.length} remaining`);

    if (ctx.signal.aborted) return { status: 'interrupted', cause: 'interrupted', message: `Cleared ${broken.length} block(s) before cancellation.`, evidence, worldDelta: { placed: [], broken } };
    if (remaining.length === 0) {
      return { status: 'done', message: `Cleared ${broken.length} block(s) in region ${lo.x},${lo.y},${lo.z}..${hi.x},${hi.y},${hi.z}.`, evidence, worldDelta: { placed: [], broken } };
    }
    return {
      status: broken.length > 0 ? 'partial' : 'failed',
      cause: lavaSkipped > 0 ? 'too_dangerous' : 'blocked',
      message: `Cleared ${broken.length} block(s); ${remaining.length} block(s) remain in the region.`,
      evidence,
      worldDelta: { placed: [], broken },
    };
  },
};
