import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { goals } from 'mineflayer-pathfinder';
import type { SkillContext } from './contract.js';
import { pickUpDrops } from './collect_drops.js';
import { equipFastest } from './dig_stairs.js';
import { digWithTimeout } from '../utils/bot_timeout.js';
import { emitTimelineEvent } from '../utils/timeline_sink.js';
import { goTo } from './world.js';

/**
 * Unified placed-station tracker for portable utility stations:
 * `crafting_table`, `furnace` / `smoker` / `blast_furnace`, and `*_bed`.
 *
 * Per-bot ownership is stored in a WeakMap so pre-existing village/base stations are
 * never dismantled while self-placed stations are reused nearby and recovered before leaving.
 * Distinguishes `travel` (temporary — must break & verify +1 pickup) vs `staging` (intentional respawn anchor).
 */

export type PortableStationKind = 'crafting_table' | 'furnace' | 'smoker' | 'blast_furnace' | 'bed';
export type StationPurpose = 'travel' | 'staging';

export interface TrackedStation {
  kind: PortableStationKind;
  blockName: string;
  pos: Vec3;
  purpose: StationPurpose;
  placedAtMs: number;
}

const RAW_FOOD_SET = new Set(['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'potato', 'kelp']);
const RAW_ORE_SET = new Set(['raw_iron', 'raw_gold', 'raw_copper', 'iron_ore', 'gold_ore', 'copper_ore']);

export function stationKindOf(name: string): PortableStationKind | null {
  if (name === 'crafting_table') return 'crafting_table';
  if (name === 'furnace' || name === 'smoker' || name === 'blast_furnace') return name;
  if (/_bed$/.test(name)) return 'bed';
  return null;
}

export function countMatchingStationItems(bot: Pick<Bot, 'inventory'>, kind: PortableStationKind): number {
  return (bot.inventory?.items?.() ?? [])
    .filter((i: any) => stationKindOf(i.name) === kind)
    .reduce((sum: number, i: any) => sum + Number(i.count ?? 1), 0);
}

const placedByBot = new WeakMap<object, TrackedStation[]>();

function listFor(bot: object): TrackedStation[] {
  let list = placedByBot.get(bot);
  if (!list) {
    list = [];
    placedByBot.set(bot, list);
  }
  return list;
}

/** Records a self-placed portable station for later reuse and recovery. */
export function recordPlacedStation(
  bot: object,
  blockName: string,
  pos: { x: number; y: number; z: number },
  purpose: StationPurpose = 'travel',
): TrackedStation | null {
  const kind = stationKindOf(blockName);
  if (!kind) return null;
  const list = listFor(bot);
  const p = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const existing = list.find((s) => s.pos.x === p.x && s.pos.y === p.y && s.pos.z === p.z && s.kind === kind);
  if (existing) {
    existing.purpose = purpose;
    return existing;
  }
  const entry: TrackedStation = { kind, blockName, pos: p, purpose, placedAtMs: Date.now() };
  list.push(entry);
  return entry;
}

export function getTrackedStations(bot: object, kind?: PortableStationKind): TrackedStation[] {
  const list = listFor(bot);
  return kind ? list.filter((s) => s.kind === kind) : [...list];
}

export function forgetTrackedStation(bot: object, pos: { x: number; y: number; z: number }): void {
  const list = listFor(bot);
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].pos.x === x && list[i].pos.y === y && list[i].pos.z === z) list.splice(i, 1);
  }
}

/** Returns the nearest still-present tracked station of `kind` within `maxDist`, pruning stale entries. */
export function findReusableTrackedStation(bot: Bot, kind: PortableStationKind, maxDist = 24): TrackedStation | null {
  const me = bot.entity?.position;
  if (!me) return null;
  const list = listFor(bot);
  let best: { entry: TrackedStation; dist: number } | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry.kind !== kind) continue;
    const live = bot.blockAt(entry.pos);
    if (!live || stationKindOf(live.name) !== kind) {
      list.splice(i, 1);
      continue;
    }
    const dist = me.distanceTo(entry.pos);
    if (dist <= maxDist && (!best || dist < best.dist)) best = { entry, dist };
  }
  return best?.entry ?? null;
}

/**
 * Pure decision helper matching `shouldRecoverPlacedFurnace` semantics across all portable stations:
 * - `staging` stations are intentionally left in place (e.g. respawn bed near portal).
 * - `furnace`/`smoker`/`blast_furnace`: recover when done and no sibling raw food/ore inputs remain.
 * - `crafting_table` / `bed`: recover when done.
 */
export function shouldRecoverStation(
  blockName: string,
  status: string,
  inv: Record<string, number>,
  currentInput?: string,
  purpose: StationPurpose = 'travel',
): boolean {
  if (purpose === 'staging') return false;
  const kind = stationKindOf(blockName);
  if (!kind || status !== 'done') return false;
  if (kind === 'furnace' || kind === 'smoker' || kind === 'blast_furnace') {
    if (currentInput && RAW_FOOD_SET.has(currentInput)) {
      return !Object.entries(inv).some(([k, v]) => RAW_FOOD_SET.has(k) && v > 0);
    }
    if (currentInput && RAW_ORE_SET.has(currentInput)) {
      return !Object.entries(inv).some(([k, v]) => RAW_ORE_SET.has(k) && v > 0);
    }
  }
  return true;
}

function findMatchingDropEntity(bot: any, center: Vec3, kind: PortableStationKind, maxDist = 8): any | null {
  let best: { e: any; d: number } | null = null;
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (!e?.position || e.isValid === false || e.name !== 'item') continue;
    const d = e.position.distanceTo(center);
    if (d > maxDist) continue;
    let itemName = '';
    try {
      const it = typeof e.getDroppedItem === 'function' ? e.getDroppedItem() : null;
      itemName = it?.name ?? '';
    } catch {
      // ignore metadata decode failures
    }
    if (!itemName || stationKindOf(itemName) !== kind) continue;
    if (!best || d < best.d) best = { e, d };
  }
  return best?.e ?? null;
}

export interface RecoverStationOptions {
  /** Radius to search for dropped station items after breaking. Default 8. */
  pickupRadius?: number;
  /** Time budget to collect dropped station items. Default 4500ms. */
  pickupWindowMs?: number;
  /** Optional pickup hook for unit tests. */
  pickupFn?: (ctx: SkillContext, around: Vec3, kind: PortableStationKind) => Promise<void>;
  /** Optional walker hook for unit tests. */
  walkToDropFn?: (ctx: SkillContext, pos: Vec3) => Promise<void>;
}

/**
 * Universal break-and-verify-pickup contract for portable stations:
 * records `beforeCount`, breaks the station, actively walks to collect the dropped item
 * within ~8 blocks, verifies `afterCount >= beforeCount + 1`, and emits structured
 * `[station] recovered` / `[station] recovery_missed` logs + timeline events.
 */
export async function recoverTrackedStation(
  ctx: SkillContext,
  pos: { x: number; y: number; z: number },
  blockName: string,
  evidence: string[],
  opts: RecoverStationOptions = {},
): Promise<boolean> {
  const bot = ctx.bot;
  const atPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const kind = stationKindOf(blockName);
  if (!kind || ctx.signal.aborted) return false;
  const pickupRadius = opts.pickupRadius ?? 8;
  const pickupWindowMs = opts.pickupWindowMs ?? 4500;
  const center = atPos.offset(0.5, 0.5, 0.5);
  const posArr = [atPos.x, atPos.y, atPos.z];

  try {
    const live = bot.blockAt(atPos);
    if (!live || stationKindOf(live.name) !== kind) {
      forgetTrackedStation(bot, atPos);
      return false;
    }
    const beforeCount = countMatchingStationItems(bot, kind);
    await equipFastest(bot, live).catch(() => undefined);
    await digWithTimeout(bot, live, true);
    // Give the server a short window to spawn the dropped item entity or update inventory before searching/declaring missed.
    const settleUntil = Date.now() + 1200;
    while (
      Date.now() < settleUntil &&
      !ctx.signal.aborted &&
      countMatchingStationItems(bot, kind) < beforeCount + 1 &&
      !findMatchingDropEntity(bot, center, kind, pickupRadius)
    ) {
      await new Promise((r) => setTimeout(r, 150));
    }

    if (opts.pickupFn) {
      await opts.pickupFn(ctx, center, kind);
    } else {
      await pickUpDrops(ctx, {
        radius: pickupRadius,
        around: center,
        wanted: (n: string) => stationKindOf(n) === kind,
        windowMs: pickupWindowMs,
      }).catch(() => undefined);
    }

    // Fallback: if still short of +1, actively walk to the nearest matching drop within 8 blocks.
    let afterCount = countMatchingStationItems(bot, kind);
    if (afterCount < beforeCount + 1 && !ctx.signal.aborted) {
      const drop = findMatchingDropEntity(bot, center, kind, pickupRadius);
      if (drop?.position) {
        if (opts.walkToDropFn) {
          await opts.walkToDropFn(ctx, drop.position);
        } else {
          const dropGoal = new goals.GoalNear(Math.floor(drop.position.x), Math.floor(drop.position.y), Math.floor(drop.position.z), 0);
          const first = await goTo(ctx, dropGoal, () => bot.entity.position.distanceTo(drop.position), 4000, false).catch(() => ({ ok: false }));
          if (!first.ok && !ctx.signal.aborted && !String((bot as any).game?.dimension ?? '').includes('nether')) {
            await goTo(ctx, dropGoal, () => bot.entity.position.distanceTo(drop.position), 4000, true).catch(() => undefined);
          }
          await new Promise((r) => setTimeout(r, 350));
        }
        afterCount = countMatchingStationItems(bot, kind);
      }
    }

    const stillThere = bot.blockAt(atPos);
    const broken = !stillThere || stationKindOf(stillThere.name) !== kind;
    const recovered = afterCount >= beforeCount + 1;
    if (broken) forgetTrackedStation(bot, atPos);

    const payload = { station: blockName, stationKind: kind, pos: posArr, beforeCount, afterCount, delta: afterCount - beforeCount };
    if (recovered) {
      ctx.log(`[station] recovered ${blockName} at (${posArr.join(',')}) (${beforeCount}->${afterCount})`);
      emitTimelineEvent('station_recovered', payload);
      evidence.push(`recovered ${blockName}: in the bag (${beforeCount}->${afterCount})`);
    } else {
      ctx.log(`[station] recovery_missed ${blockName} at (${posArr.join(',')}) (${beforeCount}->${afterCount})`);
      emitTimelineEvent('station_recovery_missed', payload);
      evidence.push(`recovered ${blockName}: not picked up (${beforeCount}->${afterCount})`);
    }
    return recovered;
  } catch {
    ctx.log(`[station] recovery_missed ${blockName} at (${posArr.join(',')}) (error)`);
    emitTimelineEvent('station_recovery_missed', { station: blockName, stationKind: kind, pos: posArr, reason: 'error' });
    return false;
  }
}

/** Recovers all tracked `travel` portable stations within `maxDist` blocks before leaving an area. */
export async function recoverNearbyTrackedStations(
  ctx: SkillContext,
  maxDist = 12,
  evidence: string[] = [],
  kinds?: readonly PortableStationKind[],
): Promise<string[]> {
  const bot = ctx.bot;
  const me = bot.entity?.position;
  if (!me || ctx.signal.aborted) return [];
  const recovered: string[] = [];
  const candidates = getTrackedStations(bot).filter(
    (s) => s.purpose === 'travel' && me.distanceTo(s.pos) <= maxDist && (!kinds || kinds.includes(s.kind)),
  );
  for (const s of candidates) {
    if (ctx.signal.aborted) break;
    if (await recoverTrackedStation(ctx, s.pos, s.blockName, evidence)) {
      recovered.push(s.blockName);
    }
  }
  return recovered;
}
