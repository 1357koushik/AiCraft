import { describe, it, expect } from 'vitest';
import { installEndermanGaze, WALK_PITCH } from '../../src/reflexes/enderman_gaze.js';

describe('walking without meeting an enderman eye', () => {
  it('lowers a dead-level look and leaves aimed looks alone', async () => {
    const seen: number[] = [];
    const bot: any = { look: async (_y: number, p: number) => void seen.push(p) };
    const stop = installEndermanGaze(bot);
    await bot.look(1, 0);
    await bot.look(1, 0.31);
    await bot.look(1, -Math.PI / 2);
    expect(seen).toEqual([WALK_PITCH, 0.31, -Math.PI / 2]);
    stop();
    await bot.look(1, 0);
    expect(seen[3]).toBe(0);
  });
});
