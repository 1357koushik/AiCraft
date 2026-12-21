import type { Bot } from 'mineflayer';
import type { SkillContext } from './contract.js';
import { heldCount } from './obtain_deps.js';
import { findReusableTrackedStation, PortableStationKind, recoverNearbyTrackedStations } from './station_tracker.js';

/** True when a station of `kind` is either tracked/placed nearby, visible within `maxDist`, or held in inventory. */
export function hasStationNearOrHeld(bot: Bot, kind: PortableStationKind, maxDist = 24): boolean {
  if (findReusableTrackedStation(bot, kind, maxDist)) return true;
  const matcher =
    kind === 'bed'
      ? (b: any) => /_bed$/.test(b.name)
      : (b: any) => b.name === kind;
  if (bot.findBlock({ matching: matcher, maxDistance: maxDist })) return true;
  if (kind === 'bed') {
    return bot.inventory.items().some((i) => /_bed$/.test(i.name));
  }
  return heldCount(bot, [kind]) > 0;
}

/** Ensures a crafting_table is reusable nearby or held before crafting a 3x3 recipe. */
export async function ensureObtainTable(
  bot: Bot,
  acquireTable: () => Promise<void>,
  maxDist = 24,
): Promise<void> {
  if (!hasStationNearOrHeld(bot, 'crafting_table', maxDist)) {
    await acquireTable();
  }
}

/** Recovers all tracked portable utility stations within `maxDist` blocks before departing an area. */
export async function recoverObtainAreaStations(
  ctx: SkillContext,
  evidence: string[],
  maxDist = 12,
): Promise<string[]> {
  return recoverNearbyTrackedStations(ctx, maxDist, evidence, ['crafting_table', 'furnace', 'smoker', 'blast_furnace', 'bed']);
}
