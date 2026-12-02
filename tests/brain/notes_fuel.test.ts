import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { formatTaskNotes, parseDecision } from '../../src/brain/decision.js';
import { buildRegistry } from '../../src/skills/registry.js';
import type { SkillDefinition } from '../../src/skills/contract.js';
import { useStationSkill } from '../../src/skills/use_station.js';

const fake = (name: string, args: z.ZodTypeAny): SkillDefinition => ({ name, summary: name, args, check: () => ({ ok: true }), run: async () => ({ status: 'done', message: '', evidence: [] }) });

describe('structured task notes', () => {
  it('formats plain string and structured milestone objects concisely', () => {
    expect(formatTaskNotes('wood first')).toBe('wood first');
    expect(formatTaskNotes({ goal: 'diamond armor', done: ['iron pickaxe', 'descend'], current: 'mine 24 diamonds', next: ['craft armor'] })).toBe(
      'goal: diamond armor | done: iron pickaxe, descend | now: mine 24 diamonds | next: craft armor'
    );
  });

  it('parses decisions with structured notes and flattens them into the step plan notes', () => {
    const reg = buildRegistry([fake('obtain', z.object({ item: z.string(), count: z.number().int() }))]);
    const r = parseDecision(
      JSON.stringify({
        notes: { goal: 'gear up', done: ['wood'], current: 'stone pickaxe' },
        steps: [{ skill: 'obtain', args: { item: 'stone_pickaxe', count: 1 } }],
        done_when: { inventory: { stone_pickaxe: '>=1' } },
      }),
      reg,
      new Set(['stone_pickaxe'])
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.plan?.notes).toBe('goal: gear up | done: wood | now: stone pickaxe');
  });
});

describe('use_station fuel-only schema and checks', () => {
  it('allows omitting input for furnaces to top up fuel, but rejects omitting input for stonecutters', () => {
    expect(useStationSkill.args.safeParse({ station: 'furnace', fuel: 'coal', count: 4 }).success).toBe(true);
    expect(useStationSkill.args.safeParse({ station: 'stonecutter', fuel: 'coal', count: 1 }).success).toBe(false);
    expect(useStationSkill.args.safeParse({ station: 'furnace', input: 'raw_iron' }).success).toBe(false);
  });

  it('checks fuel availability and rejects non-fuels cleanly', () => {
    const slots: any[] = [];
    slots[10] = { name: 'coal', count: 3, slot: 10 };
    const bot: any = {
      registry: { itemsByName: { coal: { id: 1 }, cobblestone: { id: 2 } } },
      inventory: { items: () => [slots[10]], slots },
      findBlock: () => ({ name: 'furnace', position: { x: 0, y: 64, z: 0 } }),
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(useStationSkill.check(ctx, useStationSkill.args.parse({ station: 'furnace', fuel: 'coal', count: 2 }))).toEqual({ ok: true });
    expect(useStationSkill.check(ctx, useStationSkill.args.parse({ station: 'furnace', fuel: 'cobblestone', count: 1 }))).toMatchObject({ ok: false, cause: 'invalid_args' });
    expect(useStationSkill.check(ctx, useStationSkill.args.parse({ station: 'furnace', fuel: 'coal', count: 5 }))).toMatchObject({ ok: false, cause: 'missing_item' });
  });
});
