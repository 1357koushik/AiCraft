import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { body } from './body.js';
import { noFloorColumn, BlockAt } from './void_guard.js';

/**
 * Dragon breath: the lingering purple cloud (an area_effect_cloud) the dragon leaves with its fireball and breathes
 * while perched deals magic damage, which armour does not reduce. The first live dragon fight in full diamond armour
 * went from 20 health to dead in 4 s standing in it, while go_to was stuck beside a tower. This reflex, on in the End
 * only, steps out of a cloud (or away from an incoming dragon fireball) whatever skill holds the body, and never off
 * an edge into the void.
 */

export type Hazard = { kind: 'cloud' | 'fireball'; pos: { x: number; y: number; z: number }; radius: number };

/** Margin beyond a cloud's radius that still counts as in it (the bot's own width, and the cloud growing). */
const CLOUD_MARGIN = 1.2;
/** An incoming dragon fireball this close is stepped away from before it lands. */
const FIREBALL_NEAR = 6;

/** The hazard the bot stands in or under, nearest first, or null. */
export function hazardAt(me: { x: number; y: number; z: number }, hazards: Hazard[]): Hazard | null {
  let best: Hazard | null = null;
  let bestD = Infinity;
  for (const h of hazards) {
    const flat = Math.hypot(h.pos.x - me.x, h.pos.z - me.z);
    const inside = h.kind === 'cloud' ? flat <= h.radius + CLOUD_MARGIN && Math.abs(h.pos.y - me.y) <= 3 : Math.hypot(flat, h.pos.y - me.y) <= FIREBALL_NEAR;
    if (inside && flat < bestD) {
      best = h;
      bestD = flat;
    }
  }
  return best;
}

/**
 * The direction to step out: straight away from the hazard, or the nearest turn of it (up to 135 degrees either side)
 * that does not lead over the void. Null when every way out is over the void.
 */
export function escapeHeading(blockAt: BlockAt, me: { x: number; y: number; z: number }, from: { x: number; z: number }): { x: number; z: number } | null {
  let ax = me.x - from.x;
  let az = me.z - from.z;
  const n = Math.hypot(ax, az);
  if (n < 0.05) {
    ax = 1;
    az = 0;
  } else {
    ax /= n;
    az /= n;
  }
  for (const deg of [0, 45, -45, 90, -90, 135, -135]) {
    const r = (deg * Math.PI) / 180;
    const dx = ax * Math.cos(r) - az * Math.sin(r);
    const dz = ax * Math.sin(r) + az * Math.cos(r);
    let safe = true;
    for (const step of [1, 2, 3]) if (noFloorColumn(blockAt, me.x + dx * step, me.y, me.z + dz * step)) safe = false;
    if (safe) return { x: dx, z: dz };
  }
  return null;
}

/** Reads the hazards around the bot from its entity list. */
function hazardsOf(bot: Bot): Hazard[] {
  const out: Hazard[] = [];
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (!e?.position || e === bot.entity) continue;
    if (e.name === 'area_effect_cloud') {
      // The cloud's radius is in its metadata; default to the breath cloud's starting size.
      const meta: any[] = e.metadata ?? [];
      const r = typeof meta[8] === 'number' ? meta[8] : 3;
      out.push({ kind: 'cloud', pos: e.position, radius: r });
    } else if (e.name === 'dragon_fireball') out.push({ kind: 'fireball', pos: e.position, radius: 0 });
  }
  return out;
}

/** Installs the breath guard. Returns a function that removes it. */
export function installBreathGuard(bot: Bot, onEvent: (e: { reflex: string; detail: string }) => void = () => undefined): () => void {
  let running = false;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const onTick = async () => {
    if (running || !bot.entity || !String((bot as any).game?.dimension ?? '').includes('the_end')) return;
    const me = bot.entity.position;
    const h = hazardAt(me, hazardsOf(bot));
    if (!h) return;
    const dir = escapeHeading(blockAt, me, h.pos);
    if (!dir) return;
    running = true;
    body.takeover('breath');
    onEvent({ reflex: 'breath', detail: `${h.kind === 'cloud' ? 'in dragon breath' : 'dragon fireball coming'}: stepping out` });
    try {
      try {
        (bot as any).pathfinder?.setGoal?.(null);
      } catch {
        // no pathfinder
      }
      await bot.look(Math.atan2(-dir.x, -dir.z), 0, true);
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        const p = bot.entity.position;
        if (!hazardAt(p, hazardsOf(bot))) break;
        if (noFloorColumn(blockAt, p.x + dir.x, p.y, p.z + dir.z)) break; // the edge: stop rather than fall
      }
    } finally {
      bot.clearControlStates();
      body.release();
      running = false;
    }
  };
  const tick = () => {
    void onTick();
  };
  bot.on('physicsTick', tick);
  return () => bot.off('physicsTick', tick);
}
