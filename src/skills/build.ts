import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import {
  BlueprintBlock,
  DesignSpecSchema,
  billOfMaterials,
  clearBuildProgress,
  compileDesign,
  golemBlueprint,
  loadBuildProgress,
  missingMaterials,
  saveBuildProgress,
} from '../building/design.js';
import { getLibraryDesign, loadSchematicFile, surveySite } from '../building/library.js';
import { bagCounts } from './store.js';
import { Precondition, ProgressWatchdog, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { placeSkill } from './place.js';
import { travel } from './go_to.js';
import { sleep, stripNs } from './world.js';
import { CONTAINER_RE, closeContainer, moveItems, openContainer } from './container_io.js';
import { withInventoryLock } from '../actions/reliable_craft.js';

/**
 * build: construct a block blueprint, a layered parametric design (with resumable section progress),
 * or a snow/iron golem pattern, bottom-up and checking every block in the world.
 */

const BlueprintBlockSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  block: z.string().min(1).transform(stripNs),
});

const Args = z
  .object({
    id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/).optional(),
    blocks: z.array(BlueprintBlockSchema).min(1).max(2048).optional(),
    design: DesignSpecSchema.optional(),
    library: z.string().min(1).optional(),
    schematicPath: z.string().min(1).optional(),
    survey: z.boolean().default(true),
    chunkSize: z.number().int().min(1).max(256).default(16),
    // Compiled designs can be large (a 2,000+ block tower); only an explicit blocks[] list is capped, for the reply size.
    maxBlocks: z.number().int().min(1).max(100000).optional(),
    /** Chests to restock building materials from between chunks; without these, containers within 24 blocks are used. */
    chests: z.array(z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() })).max(8).optional(),
    pattern: z.enum(['snow_golem', 'iron_golem']).optional(),
    x: z.number().int().optional(),
    y: z.number().int().optional(),
    z: z.number().int().optional(),
    count: z.number().int().min(1).max(16).default(1),
    scaffoldBlock: z.string().min(1).transform(stripNs).default('cobblestone'),
  })
  .refine(
    (a) =>
      Boolean(a.blocks?.length) ||
      Boolean(a.design) ||
      ((a.pattern !== undefined || a.library !== undefined || a.schematicPath !== undefined) && a.x !== undefined && a.y !== undefined && a.z !== undefined),
    { message: 'give blocks, design, or pattern/library/schematicPath with x, y, z' }
  );
type BuildArgs = z.infer<typeof Args>;

/** Resolves the persistent BuildProgress id for design, library, or explicit-id builds. */
export function resolveBuildId(args: Pick<BuildArgs, 'id' | 'design' | 'library' | 'x' | 'y' | 'z'>): string | undefined {
  if (args.id) return args.id;
  if (args.design?.id) return args.design.id;
  if (args.library && args.x !== undefined && args.y !== undefined && args.z !== undefined) {
    const key = args.library.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return `lib_${key}_${args.x}_${args.y}_${args.z}`;
  }
  return undefined;
}

const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const REPLACEABLE = /^(air|cave_air|void_air|water|flowing_water|lava|flowing_lava|short_grass|tall_grass|fern|large_fern|snow)$/;
const keyOf = (b: { x: number; y: number; z: number }) => `${b.x},${b.y},${b.z}`;
/** Containers this close are restocked from between chunks when the args name none. */
const RESTOCK_RADIUS = 24;

function resolveBlocks(args: BuildArgs): { blocks: BlueprintBlock[]; error?: string } {
  if (args.pattern) {
    const out: BlueprintBlock[] = [];
    for (let i = 0; i < args.count; i++) {
      out.push(...golemBlueprint(args.pattern, { x: args.x! + i * 3, y: args.y!, z: args.z! }));
    }
    return { blocks: out };
  }
  if (args.library) {
    const lib = getLibraryDesign(args.library);
    if (!lib) return { blocks: [], error: `Unknown library design "${args.library}".` };
    return { blocks: lib.buildAt({ x: args.x!, y: args.y!, z: args.z! }) };
  }
  if (args.schematicPath) {
    return { blocks: loadSchematicFile(args.schematicPath, { x: args.x!, y: args.y!, z: args.z! }) };
  }
  if (args.design) return { blocks: compileDesign(args.design) };
  return { blocks: [...args.blocks!].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z) };
}

function blockMatchesWant(bot: Bot, b: BlueprintBlock): boolean {
  const live = bot.blockAt(new Vec3(b.x, b.y, b.z));
  if (!live) return false;
  return live.name === b.block;
}

function hasSupportFace(bot: Bot, b: BlueprintBlock): boolean {
  const p = new Vec3(b.x, b.y, b.z);
  return FACES.some((f) => {
    const n = bot.blockAt(p.minus(f));
    return Boolean(n) && n!.boundingBox === 'block' && !REPLACEABLE.test(n!.name);
  });
}

function countEntitiesNear(bot: Bot, type: string, center: Vec3, radius: number): number {
  let n = 0;
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || (e as any).isValid === false) continue;
    if ((e.name ?? '').replace(/^minecraft:/, '') === type && e.position.distanceTo(center) <= radius) n++;
  }
  return n;
}

/** Containers to restock from: the ones named in the args, else every container within RESTOCK_RADIUS, nearest first. */
function restockSources(bot: Bot, args: Pick<BuildArgs, 'chests'>): Vec3[] {
  if (args.chests?.length) return args.chests.map((c) => new Vec3(c.x, c.y, c.z));
  const me = bot.entity?.position;
  if (!me || typeof (bot as any).findBlocks !== 'function') return [];
  const ids = Object.values((bot.registry as any).blocksByName as Record<string, any>).filter((b) => CONTAINER_RE.test(b.name)).map((b) => b.id);
  return (bot.findBlocks({ matching: ids, maxDistance: RESTOCK_RADIUS, count: 16 }) as Vec3[]).sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
}

/** The materials still needed for the next `chunkSize` blocks, after what the bot holds. */
export function chunkShortfall(pending: BlueprintBlock[], chunkSize: number, held: Record<string, number>): Record<string, number> {
  return missingMaterials(billOfMaterials(pending.slice(0, chunkSize)), held);
}

/** Takes what the next chunk lacks from the restock containers, nearest first. Returns what was taken. */
async function restock(ctx: SkillContext, need: Record<string, number>, sources: Vec3[], evidence: string[]): Promise<Record<string, number>> {
  const bot = ctx.bot;
  const taken: Record<string, number> = {};
  const still = { ...need };
  for (const pos of sources) {
    if (!Object.values(still).some((n) => n > 0) || ctx.signal.aborted) break;
    const block = bot.blockAt(pos);
    if (!block || !CONTAINER_RE.test(block.name)) continue;
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4) {
      const t = await travel(ctx, pos.x, pos.y, pos.z, 3);
      if (!t.ok) {
        evidence.push(`restock: could not reach the container at ${pos}: ${t.message}`);
        continue;
      }
    }
    await withInventoryLock(async () => {
      let win: any;
      try {
        win = await openContainer(bot, block);
      } catch (err) {
        evidence.push(`restock: could not open the container at ${pos}: ${(err as Error).message}`);
        return;
      }
      try {
        for (const [name, n] of Object.entries(still)) {
          if (n <= 0) continue;
          const r = await moveItems(bot, win, name, n, 'out', ctx.signal);
          if (r.moved > 0) {
            taken[name] = (taken[name] ?? 0) + r.moved;
            still[name] = n - r.moved;
          }
        }
      } finally {
        await closeContainer(bot, win);
      }
    });
  }
  const got = Object.entries(taken).map(([k, n]) => `${n} ${k}`).join(', ');
  evidence.push(`restock: took ${got || 'nothing'}${Object.values(still).some((n) => n > 0) ? `; still short ${Object.entries(still).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}`);
  return taken;
}

function evaluate(bot: Bot, args: BuildArgs): Precondition & { blocks?: BlueprintBlock[]; note?: string } {
  const resolved = resolveBlocks(args);
  if (resolved.error) return { ok: false, cause: 'invalid_args', message: resolved.error };
  const blocks = resolved.blocks;
  if (!blocks.length) return { ok: false, cause: 'invalid_args', message: 'The blueprint has no blocks to place.' };
  if (args.library && args.survey) {
    const lib = getLibraryDesign(args.library)!;
    const s = surveySite(bot, lib.site, { x: args.x!, y: args.y!, z: args.z! });
    if (!s.ok) return { ok: false, cause: 'blocked', message: `Site survey failed for ${lib.id}: ${s.issues.join('; ')}.`, fix: 'choose flat clear ground' };
  }
  const reg: any = bot.registry;
  for (const b of blocks) {
    if (!reg.itemsByName[b.block] && !reg.blocksByName[b.block]) {
      return { ok: false, cause: 'invalid_args', message: `Unknown block "${b.block}" in blueprint.` };
    }
  }
  const buildId = resolveBuildId(args);
  const doneKeys = new Set(buildId ? loadBuildProgress(buildId)?.completed ?? [] : []);
  // For golems, every block in the blueprint must be held because completed golems leave air behind.
  const remaining = args.pattern
    ? blocks
    : blocks.filter((b) => !doneKeys.has(keyOf(b)) && !blockMatchesWant(bot, b));
  const held = bagCounts(bot);
  const fmt = (m: Record<string, number>) => Object.entries(m).map(([item, n]) => `${n} ${item}`).join(', ');
  const all = missingMaterials(billOfMaterials(remaining), held);
  // Golems need every block at once. A structure needs only the next chunk in hand: the rest can come from chests
  // between chunks, so a 2,000-block build does not have to fit in the inventory.
  const short = args.pattern ? all : chunkShortfall(remaining, args.chunkSize, held);
  const note = Object.keys(all).length ? `the whole build still needs ${fmt(all)}` : undefined;
  if (Object.keys(short).length && (args.pattern || !restockSources(bot, args).length)) {
    const [first] = Object.entries(short);
    return {
      ok: false,
      cause: 'missing_item',
      message: `Missing building materials${args.pattern ? '' : ' for the next chunk'}: ${fmt(short)}.${note && !args.pattern ? ` (${note}.)` : ''}`,
      fix: `obtain ${first[1]} ${first[0]}, or put the materials in a chest within ${RESTOCK_RADIUS} blocks`,
    };
  }
  return { ok: true, blocks, note };
}

export const buildSkill: SkillDefinition<BuildArgs> = {
  name: 'build',
  summary:
    'build {blocks?: [{x,y,z,block}], design?: {id?, origin:{x,y,z}, layers:[...]}, library?: "crop_farm"|"auto_smelter"|"item_sorter"|"villager_breeder"|"trading_hall"|"mob_drop_tower", schematicPath?, pattern?: "snow_golem"|"iron_golem", x?, y?, z?, count?=1}: build a structure or library farm bottom-up (with site survey and BOM check) or summon snow/iron golems.',
  args: Args,
  check(ctx, args) {
    const r = evaluate(ctx.bot, args);
    return r.ok ? { ok: true } : r;
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const allBlocks = pre.blocks!;
    const evidence: string[] = [];
    const placed: { x: number; y: number; z: number; block: string }[] = [];

    // Golem pattern builds: construct one golem at a time so each pumpkin spawns a golem cleanly.
    if (args.pattern) {
      const origin = new Vec3(args.x!, args.y!, args.z!);
      const beforeGolems = countEntitiesNear(bot, args.pattern, origin, 24);
      let spawned = 0;
      for (let i = 0; i < args.count && !ctx.signal.aborted; i++) {
        const gBlocks = golemBlueprint(args.pattern, { x: args.x! + i * 3, y: args.y!, z: args.z! });
        const countNow = countEntitiesNear(bot, args.pattern, new Vec3(args.x! + i * 3, args.y!, args.z!), 8);
        for (const gb of gBlocks) {
          const r = await runSkill(placeSkill, ctx, { item: gb.block, x: gb.x, y: gb.y, z: gb.z });
          if (r.status === 'interrupted') {
            return { status: 'interrupted', cause: 'interrupted', message: `Interrupted after building ${spawned} of ${args.count} ${args.pattern}(s).`, evidence, worldDelta: { placed, broken: [] } };
          }
          // When the final pumpkin lands, the blocks transform into the golem, so placeSkill may see air where the pumpkin went.
          if (gb.block === 'carved_pumpkin') {
            await sleep(250);
            const afterNow = countEntitiesNear(bot, args.pattern, new Vec3(args.x! + i * 3, args.y!, args.z!), 10);
            if (afterNow > countNow) {
              spawned++;
              placed.push(gb);
              evidence.push(`summoned ${args.pattern} #${i + 1} near ${gb.x} ${gb.y} ${gb.z}`);
              break;
            }
          }
          if (r.status !== 'done') {
            return {
              status: spawned > 0 ? 'partial' : 'failed',
              cause: r.cause ?? 'blocked',
              message: `Failed placing ${gb.block} at ${gb.x} ${gb.y} ${gb.z} for ${args.pattern} #${i + 1}: ${r.message}`,
              fix: r.fix,
              evidence,
              worldDelta: { placed, broken: [] },
            };
          }
          placed.push(gb);
        }
      }
      const totalNow = countEntitiesNear(bot, args.pattern, origin, 32);
      const gained = Math.max(spawned, totalNow - beforeGolems);
      if (gained >= args.count) {
        return { status: 'done', message: `Built ${args.count} ${args.pattern}(s).`, evidence, worldDelta: { placed, broken: [] } };
      }
      return {
        status: gained > 0 ? 'partial' : 'failed',
        cause: 'blocked',
        message: `Built ${gained} of ${args.count} ${args.pattern}(s).`,
        evidence,
        worldDelta: { placed, broken: [] },
      };
    }

    // Standard blueprint / layered design / library build (supports chunked resume via buildId).
    const buildId = resolveBuildId(args);
    const completed = new Set<string>(buildId ? loadBuildProgress(buildId)?.completed ?? [] : []);
    for (const b of allBlocks) {
      if (blockMatchesWant(bot, b)) completed.add(keyOf(b));
    }

    const pending = allBlocks.filter((b) => !completed.has(keyOf(b)));
    if (pre.note) evidence.push(pre.note);
    const sources = restockSources(bot, args);
    const resumeText = buildId ? `; resume id ${buildId}` : '';
    const status = () => `placed ${completed.size} of ${allBlocks.length}${resumeText}`;
    let sinceRestock = 0;
    const watchdog = new ProgressWatchdog(90000, 0, false);
    const maxAttempts = Math.max(pending.length * 3, 12);
    let attempts = 0;

    while (pending.length > 0 && !ctx.signal.aborted && !watchdog.stuck && attempts++ < maxAttempts) {
      if (args.maxBlocks !== undefined && placed.length >= args.maxBlocks) break;
      // At each chunk boundary, make sure the next chunk's materials are in hand.
      if (sinceRestock === 0 || sinceRestock >= args.chunkSize) {
        sinceRestock = 0;
        const short = chunkShortfall(pending, args.chunkSize, bagCounts(bot));
        if (Object.keys(short).length) {
          await restock(ctx, short, sources, evidence);
          const still = chunkShortfall(pending, args.chunkSize, bagCounts(bot));
          if (Object.keys(still).length) {
            if (buildId) saveBuildProgress({ id: buildId, total: allBlocks.length, completed: [...completed], updatedAt: Date.now() });
            const what = Object.entries(still).map(([k, n]) => `${n} ${k}`).join(', ');
            return {
              status: placed.length ? 'partial' : 'failed',
              cause: 'missing_item',
              message: `Out of materials: ${status()}; the next chunk needs ${what}.`,
              fix: `obtain ${what} (or stock a chest within ${RESTOCK_RADIUS} blocks), then build again to resume`,
              evidence,
              worldDelta: { placed, broken: [] },
            };
          }
        }
      }
      // Pick the lowest-y pending block that already touches a solid face, nearest to the bot.
      const me = bot.entity.position;
      let idx = pending.findIndex((b) => hasSupportFace(bot, b));
      if (idx < 0) {
        // Need to step closer or scaffold up for higher layers.
        idx = 0;
        const next = pending[0];
        if (next.y - me.y > 4 && (bagCounts(bot)[args.scaffoldBlock] ?? 0) > 0) {
          const sx = Math.floor(me.x);
          const sz = Math.floor(me.z);
          const sy = Math.floor(me.y) + 1;
          await runSkill(placeSkill, ctx, { item: args.scaffoldBlock, x: sx, y: sy - 1, z: sz }).catch(() => undefined);
        } else if (me.distanceTo(new Vec3(next.x, next.y, next.z)) > 48) {
          await travel(ctx, next.x, next.y, next.z, 8);
        }
      } else {
        const minY = pending[idx].y;
        let bestIdx = idx;
        let bestDist = Infinity;
        for (let i = 0; i < pending.length; i++) {
          const cand = pending[i];
          if (cand.y > minY + 1) break;
          if (!hasSupportFace(bot, cand)) continue;
          const d = me.distanceTo(new Vec3(cand.x + 0.5, cand.y + 0.5, cand.z + 0.5));
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        idx = bestIdx;
      }

      const b = pending[idx];
      if (blockMatchesWant(bot, b)) {
        completed.add(keyOf(b));
        pending.splice(idx, 1);
        continue;
      }

      const r = await runSkill(placeSkill, ctx, { item: b.block, x: b.x, y: b.y, z: b.z });
      if (r.status === 'interrupted') {
        if (buildId) saveBuildProgress({ id: buildId, total: allBlocks.length, completed: [...completed], updatedAt: Date.now() });
        return { status: 'interrupted', cause: 'interrupted', message: `Build interrupted: ${status()}.`, evidence, worldDelta: { placed, broken: [] } };
      }
      if (r.status === 'done' || blockMatchesWant(bot, b)) {
        placed.push(b);
        completed.add(keyOf(b));
        pending.splice(idx, 1);
        sinceRestock++;
        watchdog.report(placed.length);
        if (buildId && placed.length % args.chunkSize === 0) {
          saveBuildProgress({ id: buildId, total: allBlocks.length, completed: [...completed], updatedAt: Date.now() });
        }
      } else {
        // Rotate failed block to the back of its layer so adjacent blocks can provide support faces.
        pending.splice(idx, 1);
        pending.push(b);
      }
    }

    if (buildId) {
      if (pending.length === 0) clearBuildProgress(buildId);
      else saveBuildProgress({ id: buildId, total: allBlocks.length, completed: [...completed], updatedAt: Date.now() });
    }

    evidence.push(`placed ${placed.length} block(s); ${completed.size}/${allBlocks.length} verified`);
    if (pending.length === 0) {
      return { status: 'done', message: `Built ${allBlocks.length} block(s) (${placed.length} newly placed).`, evidence, worldDelta: { placed, broken: [] } };
    }
    if (args.maxBlocks !== undefined && placed.length >= args.maxBlocks) {
      return {
        status: 'partial',
        cause: 'interrupted',
        message: `Built a chunk of ${placed.length}: ${status()}.`,
        evidence,
        worldDelta: { placed, broken: [] },
      };
    }
    return {
      status: placed.length > 0 ? 'partial' : 'failed',
      cause: 'blocked',
      message: `${status()}; ${pending.length} block(s) could not be placed.`,
      fix: 'clear obstructions around the build site or supply missing blocks',
      evidence,
      worldDelta: { placed, broken: [] },
    };
  },
};
