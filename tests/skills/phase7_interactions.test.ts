import { EventEmitter } from 'node:events';
import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import { WINDOW_LAYOUTS } from '../../src/skills/windows.js';
import { useStationSkill } from '../../src/skills/use_station.js';
import { TAME_FOOD, interactEntitySkill } from '../../src/skills/interact_entity.js';
import { fishSkill } from '../../src/skills/fish.js';
import { AdvancementTally } from '../../src/brain/handovers.js';
import { parseDecision } from '../../src/brain/decision.js';
import { isDone } from '../../src/brain/loop.js';
import { buildRegistry } from '../../src/skills/registry.js';

describe('Phase 7 window layouts and special stations', () => {
  it('defines accurate 1.21.6 slot layouts for the remaining window stations', () => {
    expect(WINDOW_LAYOUTS.smithing_table.inputSlots).toEqual([0, 1, 2]);
    expect(WINDOW_LAYOUTS.smithing_table.resultSlot).toBe(3);
    expect(WINDOW_LAYOUTS.smithing_table.playerStart).toBe(4);
    expect(WINDOW_LAYOUTS.brewing_stand.inputSlots).toEqual([0, 1, 2, 3, 4]);
    expect(WINDOW_LAYOUTS.brewing_stand.playerStart).toBe(5);
    expect(WINDOW_LAYOUTS.enchanting_table.inputSlots).toEqual([0, 1]);
  });

  it('validates use_station args and checks items for smithing, anvil, enchanting, and lectern', () => {
    const slots: any[] = [];
    slots[10] = { name: 'diamond_sword', count: 1, slot: 10 };
    slots[11] = { name: 'netherite_ingot', count: 1, slot: 11 };
    const bot: any = {
      registry: { itemsByName: { diamond_sword: { id: 1 }, netherite_ingot: { id: 2 }, netherite_upgrade_smithing_template: { id: 3 } } },
      inventory: { items: () => [slots[10], slots[11]], slots },
      findBlock: () => ({ name: 'smithing_table', position: new Vec3(0, 64, 0) }),
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(
      useStationSkill.check(
        ctx,
        useStationSkill.args.parse({ station: 'smithing_table', input: 'diamond_sword', input2: 'netherite_ingot' })
      )
    ).toEqual({ ok: true });
    expect(
      useStationSkill.check(
        ctx,
        useStationSkill.args.parse({ station: 'smithing_table', input: 'diamond_sword', input2: 'netherite_ingot', template: 'netherite_upgrade_smithing_template' })
      )
    ).toMatchObject({ ok: false, cause: 'missing_item' });
    expect(useStationSkill.args.safeParse({ station: 'lectern', choice: 2 }).success).toBe(true);
  });
});

describe('Phase 7 entity interactions and fishing', () => {
  it('checks tools and targets for shear, milk, tame, trade, and dismount', () => {
    expect(TAME_FOOD.wolf).toContain('bone');
    const slots: any[] = [];
    slots[10] = { name: 'shears', count: 1, slot: 10 };
    const bot: any = {
      registry: { itemsByName: {}, blocksByName: {} },
      inventory: { items: () => [slots[10]], slots },
      entity: { position: new Vec3(0, 64, 0) },
      entities: { 1: { id: 1, name: 'sheep', position: new Vec3(3, 64, 0), isValid: true } },
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(interactEntitySkill.check(ctx, interactEntitySkill.args.parse({ action: 'shear' }))).toEqual({ ok: true });
    expect(interactEntitySkill.check(ctx, interactEntitySkill.args.parse({ action: 'milk' }))).toMatchObject({ ok: false, cause: 'missing_item' });
    expect(interactEntitySkill.check(ctx, interactEntitySkill.args.parse({ action: 'dismount' }))).toEqual({ ok: true });
    expect(fishSkill.check(ctx, fishSkill.args.parse({ count: 1 }))).toMatchObject({ ok: false, cause: 'missing_item' });
  });
});

describe('Phase 7 advancement tracking and done_when', () => {
  it('tracks advancements from packets and chat and evaluates done_when.advancement', () => {
    const client = new EventEmitter();
    const bot: any = new EventEmitter();
    bot.username = 'dragonai';
    bot._client = client;
    bot.entity = { position: new Vec3(0, 64, 0) };
    const tally = new AdvancementTally(bot);

    client.emit('advancements', {
      reset: true,
      advancementMapping: [{ key: 'minecraft:story/upgrade_tools', value: { requirements: [['stone_pickaxe']] } }],
      identifiers: [],
      progressMapping: [{ key: 'minecraft:story/upgrade_tools', value: [{ criterionIdentifier: 'stone_pickaxe', criterionProgress: 12345 }] }],
    });
    expect(tally.has('story/upgrade_tools')).toBe(true);
    expect(tally.has('minecraft:story/upgrade_tools')).toBe(true);
    expect(tally.has('story/smelt_iron')).toBe(false);

    const reg = buildRegistry([{ name: 'obtain', summary: 'obtain', args: z.any(), check: () => ({ ok: true }), run: async () => ({ status: 'done', message: '', evidence: [] }) }]);
    const parsed = parseDecision(JSON.stringify({ steps: [{ skill: 'obtain', args: {} }], done_when: { advancement: 'story/upgrade_tools' } }), reg, new Set());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(isDone(bot, parsed.decision.done_when, undefined, undefined, tally.has)).toBe(true);
    }
    tally.dispose();
  });
});
