import type { Bot } from 'mineflayer';

/** The pitch used instead of a dead-level look: a little down, below any enderman's eyes. */
export const WALK_PITCH = -0.25;

/**
 * An enderman turns hostile when looked at near its eyes, and the pathfinder walks with the eyes dead level (pitch 0),
 * which meets the eyes of any enderman 20 or more blocks off on the line of travel. In the End, with mob spawning on,
 * a dragon fight was killed by endermen that way. A dead-level look becomes a slightly lowered one; looks with a pitch
 * of their own (aiming a bow, placing a block) are left alone. Walking does not depend on the pitch.
 */
export function installEndermanGaze(bot: Bot): () => void {
  const original = bot.look.bind(bot);
  (bot as any).look = (yaw: number, pitch: number, force?: boolean) => original(yaw, pitch === 0 ? WALK_PITCH : pitch, force);
  return () => {
    (bot as any).look = original;
  };
}
