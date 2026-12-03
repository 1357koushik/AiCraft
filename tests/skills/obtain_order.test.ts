import { describe, it, expect } from 'vitest';
import { minedDeep } from '../../src/skills/obtain.js';

describe('obtain ingredient order', () => {
  it('knows which ingredients are dug deep', () => {
    expect(minedDeep('diamond')).toBe(true);
    expect(minedDeep('redstone')).toBe(true);
    expect(minedDeep('stick')).toBe(false);
    expect(minedDeep('cobblestone')).toBe(false);
  });
});

describe('obtain food', () => {
  it('cooks the meat of the nearest farm animal, beef when none is in sight', async () => {
    const { foodFor } = await import('../../src/skills/obtain.js');
    const { Vec3 } = await import('vec3');
    const bot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      entities: { 1: { name: 'sheep', position: new Vec3(30, 64, 0) }, 2: { name: 'pig', position: new Vec3(8, 64, 0) }, 3: { name: 'zombie', position: new Vec3(2, 64, 0) } },
    };
    expect(foodFor(bot)).toBe('cooked_porkchop');
    expect(foodFor({ entity: bot.entity, entities: {} })).toBe('cooked_beef');
  });
});
