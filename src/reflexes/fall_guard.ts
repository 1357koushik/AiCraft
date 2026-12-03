import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { body } from './body.js';

/**
 * Water bucket clutch. A perched Ender Dragon flings a player high into the air; the first live fight was thrown to
 * y 123 and died on landing at 17.8 health with a water bucket in its bag. While falling far enough to be hurt badly,
 * this reflex holds the bucket, looks straight down, puts water on the landing block as it comes into reach, and
 * scoops it back up once down. Not in the Nether, where water boils away.
 */

/** Falls at least this long are always clutched. */
const ALWAYS_CLUTCH = 12;
/** Water can be placed this far below the feet (the block reach from the eyes). */
const PLACE_REACH = 4.5;

/** Damage from a fall of `blocks` (one per block past the third). */
export const fallDamage = (blocks: number) => Math.max(0, Math.ceil(blocks - 3));

/** True when a fall of `blocks` should be clutched at `health`: a long one, or one that would leave 4 or less. */
export function shouldClutch(blocks: number, health: number): boolean {
  return blocks >= ALWAYS_CLUTCH || (blocks > 4 && health - fallDamage(blocks) <= 4);
}

/** The top of the first solid block below `pos`, within 96 blocks, or null. */
function groundBelow(bot: Bot, pos: Vec3): number | null {
  for (let dy = 1; dy <= 96; dy++) {
    const b: any = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) - dy, Math.floor(pos.z)));
    if (!b) return null;
    if (b.boundingBox === 'block' || b.name === 'water') return b.position.y + 1;
  }
  return null;
}

export function installFallGuard(bot: Bot, onEvent: (e: { reflex: string; detail: string }) => void = () => undefined): () => void {
  let topY: number | null = null;
  let armed = false;
  let placed = false;
  let busy = false;

  const reset = () => {
    topY = null;
    armed = false;
    placed = false;
  };

  const onTick = async () => {
    const e: any = bot.entity;
    if (!e || busy) return;
    const dim = String((bot as any).game?.dimension ?? '');
    if (e.onGround || e.isInWater) {
      if (placed) {
        // Down: take the water back.
        busy = true;
        try {
          const bucket = bot.inventory.items().find((i) => i.name === 'bucket');
          if (bucket) {
            await bot.equip(bucket, 'hand').catch(() => undefined);
            await bot.look(bot.entity.yaw, -Math.PI / 2, true);
            bot.activateItem();
          }
          onEvent({ reflex: 'fall', detail: 'landed in the water; scooped it back up' });
        } finally {
          body.release();
          busy = false;
        }
      } else if (armed) body.release();
      reset();
      return;
    }
    topY = Math.max(topY ?? e.position.y, e.position.y);
    if (dim.includes('nether') || (e.velocity?.y ?? 0) > -0.4) return;
    const ground = groundBelow(bot, e.position);
    if (ground === null) return;
    const fall = topY - ground;
    if (!shouldClutch(fall, bot.health)) return;
    const water = bot.inventory.items().find((i) => i.name === 'water_bucket');
    if (!water && !placed) return;
    busy = true;
    try {
      if (!armed) {
        armed = true;
        body.takeover('fall');
        onEvent({ reflex: 'fall', detail: `falling ${fall.toFixed(0)} blocks: water bucket ready` });
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // no pathfinder
        }
        bot.clearControlStates();
      }
      if (water && bot.heldItem?.name !== 'water_bucket') await bot.equip(water, 'hand').catch(() => undefined);
      await bot.look(bot.entity.yaw, -Math.PI / 2, true);
      // Within reach of the landing block: put the water down (again each tick until it shows).
      if (!placed && e.position.y - ground <= PLACE_REACH + 0.5) {
        bot.activateItem();
        // The water may land in the same tick as the bot: scoop up after landing either way.
        placed = true;
        onEvent({ reflex: 'fall', detail: `water put down at ${Math.floor(e.position.x)} ${ground} ${Math.floor(e.position.z)}, ${(e.position.y - ground).toFixed(1)} blocks up` });
      }
    } finally {
      busy = false;
    }
  };
  const tick = () => {
    void onTick();
  };
  bot.on('physicsTick', tick);
  return () => bot.off('physicsTick', tick);
}
