import { describe, it, expect } from 'vitest';
import { stepApplies } from '../../src/skills/contract.js';

describe('plan steps run only if', () => {
  const step = (onlyIf?: any) => ({ skill: 'rest', args: {}, onlyIf }) as any;
  it('runs a step with no condition', () => {
    expect(stepApplies(step(), { health: 20 })).toBe(true);
  });
  it('checks health and dimension', () => {
    expect(stepApplies(step({ healthBelow: 16 }), { health: 5 })).toBe(true);
    expect(stepApplies(step({ healthBelow: 16 }), { health: 20 })).toBe(false);
    expect(stepApplies(step({ dimension: 'overworld' }), { game: { dimension: 'minecraft:overworld' } })).toBe(true);
    expect(stepApplies(step({ dimension: 'overworld' }), { game: { dimension: 'minecraft:the_nether' } })).toBe(false);
    expect(stepApplies(step({ healthBelow: 16, dimension: 'the_nether' }), { health: 5, game: { dimension: 'minecraft:the_nether' } })).toBe(true);
  });
});

describe('plan steps run only if the bot lacks something', () => {
  const step = (onlyIf?: any) => ({ skill: 'portal', args: {}, onlyIf }) as any;
  const bot = (items: string[], health = 20) => ({ health, game: { dimension: 'minecraft:the_nether' }, inventory: { items: () => items.map((name) => ({ name })) } });
  it('goes when hurt or without a shield, and not when neither', () => {
    const c = { dimension: 'the_nether', anyOf: [{ healthBelow: 16 }, { lacks: 'shield' }] };
    expect(stepApplies(step(c), bot(['shield'], 20))).toBe(false);
    expect(stepApplies(step(c), bot(['shield'], 5))).toBe(true);
    expect(stepApplies(step(c), bot([], 20))).toBe(true);
  });
});

describe('plan steps run only at night', () => {
  it('reads the world clock', () => {
    const step = { skill: 'shelter', args: {}, onlyIf: { night: true } } as any;
    expect(stepApplies(step, { time: { timeOfDay: 18000 } } as any)).toBe(true);
    expect(stepApplies(step, { time: { timeOfDay: 6000 } } as any)).toBe(false);
  });
});

describe('plan steps run only if the bot is short of meals', () => {
  it('counts cooked food held', () => {
    const step = { skill: 'portal', args: {}, onlyIf: { anyOf: [{ mealsBelow: 6 }] } } as any;
    const bot = (items: Array<[string, number]>) => ({ inventory: { items: () => items.map(([name, count]) => ({ name, count })) } });
    expect(stepApplies(step, bot([['cooked_mutton', 1], ['cooked_chicken', 2]]) as any)).toBe(true);
    expect(stepApplies(step, bot([['cooked_beef', 6]]) as any)).toBe(false);
  });
});
