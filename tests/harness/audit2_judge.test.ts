import { describe, it, expect } from 'vitest';
import { HELPING_COMMAND, validateEvents } from '../../src/harness/judged_run.js';
import { countBlocksNear } from '../../src/oracle/probe.js';
import { evaluateExpectations, validateExpectations } from '../../src/oracle/expect.js';

describe('events that help the bot', () => {
  it('tells helping commands from the world doing things to the bot', () => {
    for (const c of ['give dragonai diamond 1', 'effect give dragonai regeneration 10', 'enchant dragonai sharpness 5', 'item replace entity dragonai armor.head with diamond_helmet', 'xp add dragonai 30', 'tp dragonai 0 64 0']) expect(HELPING_COMMAND.test(c)).toBe(true);
    for (const c of ['summon zombie 1 64 1', 'time set midnight', 'kill dragonai', 'weather thunder', 'setblock 1 64 1 air']) expect(HELPING_COMMAND.test(c)).toBe(false);
  });

  it('accepts testInput only as true, beside at and command', () => {
    expect(validateEvents([{ at: 5, command: 'give dragonai cobblestone 8', testInput: true }])[0]).toMatchObject({ testInput: true });
    expect(() => validateEvents([{ at: 5, command: 'give dragonai cobblestone 8', testInput: false }])).toThrow();
    expect(() => validateEvents([{ at: 5, command: 'give dragonai cobblestone 8', other: 1 }])).toThrow();
  });
});

describe('blocks around the bot', () => {
  it('counts matching blocks in a cube around the end position, by execute if block', async () => {
    const asked: string[] = [];
    const rcon: any = { command: async (c: string) => (asked.push(c), /if block 10 64 10 #minecraft:stone_bricks$/.test(c) ? 'Test passed' : 'Test failed') };
    const n = await countBlocksNear(rcon, '#stone_bricks', 1, [10.5, 64, 10.5]);
    expect(n).toBe(1);
    expect(asked.length).toBe(27);
  });

  it('passes nearBlocks only with enough of them, and rejects a radius that would flood RCON', () => {
    const exp = { nearBlocks: { block: '#minecraft:stone_bricks', radius: 3 } };
    validateExpectations(exp);
    expect(() => validateExpectations({ nearBlocks: { block: '#minecraft:stone_bricks', radius: 9 } })).toThrow();
    const base: any = { items: {}, advancements: new Set(), statDeltas: {}, deaths: 0 };
    expect(evaluateExpectations(exp, { ...base, nearBlocksCount: 4 }, { stats: '', advancements: '' })[0].ok).toBe(true);
    expect(evaluateExpectations(exp, { ...base, nearBlocksCount: 0 }, { stats: '', advancements: '' })[0].ok).toBe(false);
  });
});
