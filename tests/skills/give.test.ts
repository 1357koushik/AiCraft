import { describe, it, expect } from 'vitest';
import { missingToDrop } from '../../src/skills/give.js';

/**
 * Plays out give's retry loop with a player who stands still: each round the bot drops missingToDrop(...), the player
 * picks up some of it, and the rest lies at their feet until the bot fetches it back (or fails to).
 */
function simulate(count: number, rounds: Array<{ pickedUpOfDrop: number; botFetchesLeftover: boolean; lateLeftoverPickup?: number }>) {
  let pickedUp = 0;
  let onGround = 0;
  let released = 0;
  for (const r of rounds) {
    const n = missingToDrop(count, pickedUp, onGround);
    released += n;
    const take = Math.min(r.pickedUpOfDrop, n);
    pickedUp += take;
    onGround += n - take;
    if (r.lateLeftoverPickup) {
      const late = Math.min(r.lateLeftoverPickup, onGround);
      pickedUp += late;
      onGround -= late;
    }
    if (r.botFetchesLeftover) {
      released -= onGround;
      onGround = 0;
    }
  }
  return { pickedUp, onGround, released };
}

describe('give', () => {
  it('drops only what is still missing, less what lies at the player\'s feet', () => {
    expect(missingToDrop(5, 0, 0)).toBe(5);
    expect(missingToDrop(5, 3, 0)).toBe(2);
    expect(missingToDrop(5, 3, 2)).toBe(0);
    expect(missingToDrop(2, 3, 0)).toBe(0);
  });

  it('never gives more than asked across retries, even when a leftover is picked up late', () => {
    // The standing-guard runs: 1 of 2 bread landed beside the owner; the old retry gave again and the owner ended with 3.
    const lateGrab = simulate(2, [
      { pickedUpOfDrop: 1, botFetchesLeftover: false },
      { pickedUpOfDrop: 1, botFetchesLeftover: false, lateLeftoverPickup: 1 },
      { pickedUpOfDrop: 1, botFetchesLeftover: false },
    ]);
    expect(lateGrab.pickedUp).toBe(2);
    expect(lateGrab.released).toBeLessThanOrEqual(2);

    const fetched = simulate(5, [
      { pickedUpOfDrop: 3, botFetchesLeftover: true },
      { pickedUpOfDrop: 2, botFetchesLeftover: true },
    ]);
    expect(fetched.pickedUp).toBe(5);
    expect(fetched.released).toBe(5);
  });
});
