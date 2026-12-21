import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { body } from './body.js';
import { canPreemptReflex } from './state_machine.js';

/**
 * Water bucket clutch. A perched Ender Dragon flings a player high into the air; the first live fight was thrown to
 * y 123 and died on landing at 17.8 health with a water bucket in its bag. While falling far enough to be hurt badly,
 * this reflex holds the bucket, looks straight down, puts water on the landing block as it comes into reach, and
 * scoops it back up once down. Not in the Nether, where water boils away.
 */

/** Falls at least this long are always clutched. */
const ALWAYS_CLUTCH = 12;
/** How long to rest in the water after landing before scooping it back up. */
const SETTLE_MS = 400;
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

/**
 * Fills the empty bucket from the water at `at` (or any water block right around the bot): walks back within reach
 * when it landed a few blocks off, looks at the water block and uses the bucket. True when a water bucket is held after.
 */
async function scoopBack(bot: Bot, at: { x: number; y: number; z: number } | null): Promise<boolean> {
  const has = () => bot.inventory.items().some((i) => i.name === 'water_bucket');
  const bucket = bot.inventory.items().find((i) => i.name === 'bucket');
  if (!bucket) return has();
  const me = bot.entity.position;
  let target: Vec3 | null = null;
  const cells = at ? [new Vec3(at.x, at.y, at.z)] : [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 0; dy++) cells.push(me.floored().offset(dx, dy, dz));
  for (const c of cells) {
    const b: any = bot.blockAt(c);
    if (b?.name === 'water' && (b.metadata ?? 0) === 0) {
      target = c;
      break;
    }
  }
  if (!target) return has();
  const centre = target.offset(0.5, 0.5, 0.5);
  if (bot.entity.position.offset(0, 1.62, 0).distanceTo(centre) > 4.2) {
    // Walk back toward it for up to 2 s.
    await bot.lookAt(centre, true);
    bot.setControlState('forward', true);
    const until = Date.now() + 2000;
    while (Date.now() < until && bot.entity.position.offset(0, 1.62, 0).distanceTo(centre) > 3.5) await new Promise((r) => setTimeout(r, 100));
    bot.clearControlStates();
  }
  await bot.equip(bucket, 'hand').catch(() => undefined);
  for (let i = 0; i < 3 && !has(); i++) {
    await bot.lookAt(centre, true);
    bot.activateItem();
    await new Promise((r) => setTimeout(r, 250));
  }
  return has();
}

export function installFallGuard(bot: Bot, onEvent: (e: { reflex: string; detail: string }) => void = () => undefined): () => void {
  let topY: number | null = null;
  let armed = false;
  let placed = false;
  let busy = false;
  /** Bucket in hand and looking straight down: from here on the reflex only uses the bucket, with no waits. */
  let ready = false;
  let landedAt: number | null = null;
  /** Where the clutch water went (the cell on the landing block). */
  let waterAt: { x: number; y: number; z: number } | null = null;

  const reset = () => {
    topY = null;
    armed = false;
    placed = false;
    ready = false;
    landedAt = null;
    waterAt = null;
  };

  const onTick = async () => {
    const e: any = bot.entity;
    if (!e || busy) return;
    const dim = String((bot as any).game?.dimension ?? '');
    if (e.onGround || e.isInWater) {
      // Take the water back only once settled in it: scooped the moment the client touched it, the water was gone on
      // the server before the landing, and the seed 7 fight died on bare ground with the clutch done.
      if (placed) {
        landedAt ??= Date.now();
        if (Date.now() - landedAt < SETTLE_MS || Math.abs(e.velocity?.y ?? 0) > 0.1) return;
      }
      if (placed) {
        // Down: take the water back.
        busy = true;
        try {
          // Aim at the block the water went into, not straight down: the bot lands a few blocks off it when falling at
          // an angle, and a scoop at the bare ground below left the next fall with an empty bucket (a fight died so).
          const ok = await body.runAsReflex(() => scoopBack(bot, waterAt));
          onEvent({ reflex: 'fall', detail: ok ? 'landed; scooped the water back up' : `landed; could not scoop the water back up${waterAt ? ` at ${waterAt.x} ${waterAt.y} ${waterAt.z}` : ''}` });
        } finally {
          body.release('fall');
          busy = false;
        }
      } else if (armed) body.release('fall');
      reset();
      return;
    }
    topY = Math.max(topY ?? e.position.y, e.position.y);
    if (dim.includes('nether')) return;
    const vy = e.velocity?.y ?? 0;
    const ground = groundBelow(bot, e.position);
    if (ground === null) return;
    // Thrown upward (a dragon's wings) high enough to be hurt coming down: get ready on the way up. Arming only once
    // falling lost the ticks spent equipping and looking down, and a 42-block fall ended 0.7 s after it armed.
    const launched = vy > 0.5 && e.position.y - ground > 4;
    if (!launched && vy > -0.4) return;
    const fall = launched ? Math.max(ALWAYS_CLUTCH, topY - ground) : topY - ground;
    if (!shouldClutch(fall, bot.health)) return;
    const water = bot.inventory.items().find((i) => i.name === 'water_bucket');
    if (!water && !placed) return;
    const height = e.position.y - ground;
    // The last ticks: no awaits, so no tick is lost. At terminal speed the bot covers about 4 blocks a tick, and the
    // live fight once put the water down at 0.0 blocks up, too late. From the predicted reach on, use the bucket every
    // tick (out of reach it does nothing) until the bot lands.
    // Ready (bucket in hand, looking down): from here only the height check and the bucket, every tick, with no awaits.
    // Re-awaiting the look each tick let `busy` skip the next one, and at 3.9 blocks a tick that stepped over the
    // window: a 59-block fall placed no water at all.
    const lookingDown = Math.abs((bot.entity.pitch ?? 0) + Math.PI / 2) < 0.15;
    if (armed && bot.heldItem?.name === 'water_bucket' && lookingDown) {
      if (height > PLACE_REACH - (e.velocity?.y ?? 0) * 2) return;
      bot.activateItem();
      if (!placed) {
        waterAt = { x: Math.floor(e.position.x), y: ground, z: Math.floor(e.position.z) };
        onEvent({ reflex: 'fall', detail: `water going down at ${waterAt.x} ${ground} ${waterAt.z}, ${height.toFixed(1)} blocks up` });
      }
      placed = true;
      return;
    }
    if (!armed && !canPreemptReflex(body.reason, 'fall')) return;
    busy = true;
    try {
      await body.runAsReflex(async () => {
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
        ready = bot.heldItem?.name === 'water_bucket';
      });
    } finally {
      busy = false;
    }
  };
  const tick = () => {
    void onTick();
  };
  bot.on('physicsTick', tick);
  // Diagnostics: what throws the bot upward. The server sends the bot's own velocity (1/8000 block per tick); a strong
  // upward one is logged with what is near, at most once a second.
  let lastPushLog = 0;
  const onVelocity = (p: any) => {
    if (!bot.entity || p?.entityId !== bot.entity.id) return;
    const vy = (p.velocityY ?? p.velocity?.y ?? 0) / 8000;
    if (vy < 0.5 || Date.now() - lastPushLog < 1000) return;
    lastPushLog = Date.now();
    const me = bot.entity.position;
    const dragon: any = Object.values(bot.entities ?? {}).find((x: any) => x?.name === 'ender_dragon');
    const vx = (p.velocityX ?? p.velocity?.x ?? 0) / 8000;
    const vz = (p.velocityZ ?? p.velocity?.z ?? 0) / 8000;
    onEvent({ reflex: 'fall', detail: `server pushed the bot up: velocity ${vx.toFixed(2)} ${vy.toFixed(2)} ${vz.toFixed(2)} at ${me.floored()}${dragon ? `, dragon ${dragon.position.distanceTo(me).toFixed(1)} away at ${dragon.position.floored()}` : ''}` });
  };
  (bot as any)._client?.on?.('entity_velocity', onVelocity);
  return () => {
    bot.off('physicsTick', tick);
    (bot as any)._client?.off?.('entity_velocity', onVelocity);
  };
}
