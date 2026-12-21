import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { equipWithTimeout, placeBlockWithTimeout } from '../utils/bot_timeout.js';

export interface PillarResult {
  status: 'success' | 'failed' | 'interrupted';
  placed: number;
  reason?: string;
}

const SCAFFOLD_BLOCKS = [
  'cobblestone',
  'cobbled_deepslate',
  'netherrack',
  'dirt',
  'blackstone',
  'basalt',
  'stone',
  'end_stone',
  'oak_planks',
  'spruce_planks',
  'birch_planks',
] as const;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function pickPillarItem(bot: Bot): any | null {
  const items = bot.inventory?.items?.() ?? [];
  for (const name of SCAFFOLD_BLOCKS) {
    const match = items.find((i: any) => i.name === name && i.count > 0);
    if (match) return match;
  }
  return null;
}

/**
 * Timeout-guarded pillar-up helper replacing the legacy `src/actions/techniques.ts` import in reflexes.
 * Places up to `height` (clamped 1..12) solid blocks beneath the bot with explicit equip/place timeouts.
 */
export async function pillarUp(
  bot: Bot,
  height = 3,
  abortSignal?: AbortSignal,
  isCurrent?: () => boolean,
): Promise<PillarResult> {
  const targetHeight = Math.min(Math.max(Math.floor(height), 1), 12);
  let placed = 0;
  const origPitch = bot.entity?.pitch ?? 0;
  const origYaw = bot.entity?.yaw ?? 0;

  try {
    for (let i = 0; i < targetHeight; i++) {
      if (abortSignal?.aborted || (isCurrent && !isCurrent())) {
        return { status: 'interrupted', placed, reason: 'Pillar up cancelled by signal.' };
      }
      const blockItem = pickPillarItem(bot);
      if (!blockItem) {
        return {
          status: placed > 0 ? 'success' : 'failed',
          placed,
          reason: `Ran out of scaffolding blocks after pillaring ${placed} block(s).`,
        };
      }

      const startPos = bot.entity.position.clone();
      const groundPos = startPos.floored().offset(0, -1, 0);
      const groundBlock = bot.blockAt(groundPos);
      if (!groundBlock || groundBlock.boundingBox !== 'block') {
        return { status: placed > 0 ? 'success' : 'failed', placed, reason: 'No solid block beneath to jump from.' };
      }

      const ceilingPos = startPos.floored().offset(0, 2, 0);
      const ceilingBlock = bot.blockAt(ceilingPos);
      if (ceilingBlock && ceilingBlock.boundingBox === 'block') {
        return {
          status: placed > 0 ? 'success' : 'failed',
          placed,
          reason: `Pillaring halted: ceiling obstruction directly overhead at y=${ceilingPos.y}.`,
        };
      }

      const targetPos = groundPos.offset(0, 1, 0);
      const existing = bot.blockAt(targetPos);
      if (existing && existing.boundingBox === 'block') {
        return {
          status: placed > 0 ? 'success' : 'failed',
          placed,
          reason: `Pillaring halted: target position ${targetPos.x}, ${targetPos.y}, ${targetPos.z} already obstructed.`,
        };
      }

      await equipWithTimeout(bot, blockItem, 'hand', 2000);
      await bot.look(bot.entity.yaw, -Math.PI / 2, true).catch(() => undefined);

      bot.setControlState('jump', true);
      let jumped = false;
      for (let t = 0; t < 15; t++) {
        if (abortSignal?.aborted || (isCurrent && !isCurrent())) {
          bot.setControlState('jump', false);
          return { status: 'interrupted', placed, reason: 'Pillar up cancelled during jump apex wait.' };
        }
        await sleep(30);
        if (bot.entity.position.y - startPos.y > 1.12) {
          jumped = true;
          break;
        }
      }
      bot.setControlState('jump', false);
      if (!jumped) {
        return {
          status: placed > 0 ? 'success' : 'failed',
          placed,
          reason: `Pillaring halted: jump apex not reached at height ${placed + 1}.`,
        };
      }

      await sleep(50);
      try {
        await placeBlockWithTimeout(bot, groundBlock, new Vec3(0, 1, 0), 1500);
        placed++;
      } catch {
        if (bot.entity.position.y - startPos.y >= 0.9) {
          try {
            await sleep(80);
            await placeBlockWithTimeout(bot, groundBlock, new Vec3(0, 1, 0), 1500);
            placed++;
          } catch {
            return { status: placed > 0 ? 'success' : 'failed', placed, reason: 'Failed to place block under feet.' };
          }
        } else {
          return { status: placed > 0 ? 'success' : 'failed', placed, reason: 'Missed jump window while pillaring.' };
        }
      }
      await sleep(40);
    }
    return { status: 'success', placed };
  } catch (err) {
    return { status: placed > 0 ? 'success' : 'failed', placed, reason: (err as Error).message };
  } finally {
    try {
      bot.setControlState('jump', false);
      await bot.look(origYaw, origPitch, true).catch(() => undefined);
    } catch {
      // ignore cleanup failures
    }
  }
}
