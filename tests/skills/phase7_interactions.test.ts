import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import { WINDOW_LAYOUTS, beaconStep, effectIdByName, lecternStep } from '../../src/skills/windows.js';
import { useStationSkill } from '../../src/skills/use_station.js';
import { TAME_FOOD, interactEntitySkill, leashConfirmed, metadataKey, useItemChanged } from '../../src/skills/interact_entity.js';
import { fishSkill, inventoryGain } from '../../src/skills/fish.js';

// Equipping is stood in for: the fake bots hold what they need already.
vi.mock('../../src/skills/equip.js', async (orig) => ({ ...((await orig()) as any), equipItem: async () => null }));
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

// ---------------------------------------------------------------------------------------------
// proof-2: each of these reports done only on what the server shows.
// ---------------------------------------------------------------------------------------------

const io = { sleep: async () => undefined };
const registry = { effectsByName: { Speed: { id: 0, name: 'Speed' }, Haste: { id: 2, name: 'Haste' }, JumpBoost: { id: 7, name: 'JumpBoost' }, Regeneration: { id: 9, name: 'Regeneration' } } };

/** A beacon window: slot 0 is the payment, 1..36 the player's inventory, with `iron` ingots at slot 5. */
function beaconWindow(iron: number) {
  const slots: any[] = new Array(37).fill(null);
  if (iron) slots[5] = { name: 'iron_ingot', count: iron };
  return { id: 7, slots, inventoryStart: 1, inventoryEnd: 37 };
}
const putFrom = (win: any) => async (_bot: any, _w: any, item: string, dst: number) => {
  const src = win.slots.findIndex((s: any, i: number) => i > 0 && s?.name === item);
  if (src < 0) return 0;
  win.slots[dst] = { name: item, count: 1 };
  win.slots[src].count--;
  if (!win.slots[src].count) win.slots[src] = null;
  return 1;
};

describe('proof-2: beacon', () => {
  it('beacon fails at level 0', async () => {
    const win = beaconWindow(3);
    const sent: any[] = [];
    const bot: any = { registry, _client: { write: (n: string, p: any) => sent.push([n, p]) } };
    const r = await beaconStep(bot, win, () => undefined, { station: 'beacon', input: 'iron_ingot', effect: 'speed' }, [], { put: putFrom(win), ...io });
    expect(r).toMatchObject({ status: 'failed', cause: 'blocked' });
    expect(r.message).toMatch(/beacon pyramid inactive/);
    expect(sent).toEqual([]);
    expect(win.slots[5].count).toBe(3);
  });

  it('beacon done only when payment consumed and effect matches', async () => {
    const run = async (server: 'honest' | 'ignores' | 'other_effect') => {
      const win = beaconWindow(3);
      const props = new Map<number, number>([[0, 2]]);
      const sent: any[] = [];
      const bot: any = {
        registry,
        _client: {
          write: (n: string, p: any) => {
            sent.push([n, p]);
            if (server === 'ignores') return;
            win.slots[0] = null; // the server takes the payment
            props.set(1, server === 'honest' ? p.primary_effect + 1 : 1);
          },
        },
      };
      const r = await beaconStep(bot, win, (i) => props.get(i), { station: 'beacon', input: 'iron_ingot', effect: 'jump_boost' }, [], { put: putFrom(win), ...io });
      return { r, sent };
    };
    const ok = await run('honest');
    expect(ok.r.status).toBe('done');
    // The effect is looked up by name in the registry and sent in the 1.21.6 field names.
    expect(ok.sent[0]).toEqual(['set_beacon_effect', { primary_effect: 7, secondary_effect: undefined }]);
    expect((await run('ignores')).r).toMatchObject({ status: 'failed', cause: 'server_rejected' });
    expect((await run('other_effect')).r.message).toMatch(/different effect/);
  });
});

describe('proof-2: lectern', () => {
  it('lectern reports page delta', async () => {
    const props = new Map<number, number>([[0, 2]]);
    const bot: any = { inventory: { slots: [] }, _client: { write: (_n: string, p: any) => p.enchantment === 2 && props.set(0, 3) } };
    const next = await lecternStep(bot, { id: 3 }, (i) => props.get(i), { station: 'lectern', choice: 2 }, [], { put: async () => 0, ...io });
    expect(next.status).toBe('done');
    expect(next.message).toMatch(/from page 3 to 4 \(\+1\)/);
    // Previous page on a server that does nothing: no change, so not done.
    const prev = await lecternStep(bot, { id: 3 }, (i) => props.get(i), { station: 'lectern', choice: 1 }, [], { put: async () => 0, ...io });
    expect(prev).toMatchObject({ status: 'failed', cause: 'blocked' });
  });

  it('take book is done only when the book reaches the inventory', async () => {
    const slots: any[] = [];
    const bot: any = { inventory: { slots }, _client: { write: () => { slots[20] = { name: 'written_book', count: 1 }; } } };
    expect((await lecternStep(bot, { id: 3 }, () => 0, { station: 'lectern', choice: 3 }, [], { put: async () => 0, ...io })).status).toBe('done');
    const empty: any = { inventory: { slots: [] }, _client: { write: () => undefined } };
    expect((await lecternStep(empty, { id: 3 }, () => 0, { station: 'lectern', choice: 3 }, [], { put: async () => 0, ...io })).status).toBe('failed');
  });

  it('looks effects up by name', () => {
    expect(effectIdByName(registry, 'minecraft:jump_boost')).toBe(7);
    expect(effectIdByName(registry, 'Haste')).toBe(2);
    expect(effectIdByName(registry, 'flying')).toBeNull();
  });
});

describe('proof-2: entities and fishing', () => {
  function leashBot(server: 'attaches' | 'silent') {
    const client = new EventEmitter() as any;
    client.write = () => undefined;
    const slots: any[] = [];
    slots[36] = { name: 'lead', count: 2, slot: 36 };
    const cow = { id: 42, name: 'cow', position: new Vec3(1, 64, 0), isValid: true, height: 1.4 };
    const bot: any = {
      _client: client,
      registry: { itemsByName: {}, blocksByName: {} },
      inventory: { items: () => slots.filter(Boolean), slots },
      entity: { id: 1, position: new Vec3(0, 64, 0) },
      entities: { 42: cow },
      lookAt: async () => undefined,
      activateEntity: async () => {
        if (server === 'silent') return;
        slots[36].count--;
        client.emit('attach_entity', { entityId: 42, vehicleId: 1 });
      },
    };
    return bot;
  }

  it('leash done only after attach_entity', async () => {
    const ctx = (bot: any) => ({ bot, signal: new AbortController().signal, log: () => undefined });
    const ok = await interactEntitySkill.run(ctx(leashBot('attaches')) as any, interactEntitySkill.args.parse({ action: 'leash', entity: 'cow' }));
    expect(ok.status).toBe('done');
    const silent = await interactEntitySkill.run(ctx(leashBot('silent')) as any, interactEntitySkill.args.parse({ action: 'leash', entity: 'cow' }));
    expect(silent).toMatchObject({ status: 'failed', cause: 'blocked' });
    expect(silent.message).toMatch(/did not attach/);
    expect(leashConfirmed({ attached: true, leadsBefore: 2, leadsAfter: 2 })).toBe(false);
  });

  it('use_item is done only when the item is used or the mob changes', () => {
    expect(useItemChanged({ heldBefore: 3, heldAfter: 2, metaBefore: 'a', metaAfter: 'a' })).toBe(true);
    expect(useItemChanged({ heldBefore: 3, heldAfter: 3, metaBefore: 'a', metaAfter: 'b' })).toBe(true);
    expect(useItemChanged({ heldBefore: 3, heldAfter: 3, metaBefore: 'a', metaAfter: 'a' })).toBe(false);
    expect(metadataKey({ metadata: [1, 2n] })).toBe('[1,"2"]');
  });

  it('fish catch requires an inventory gain', async () => {
    const fishBot = (catchSomething: boolean) => {
      const slots: any[] = [];
      slots[36] = { name: 'fishing_rod', count: 1, slot: 36 };
      return {
        registry: { blocksByName: { water: { id: 9 } }, itemsByName: {} },
        inventory: { items: () => slots.filter(Boolean), slots },
        entity: { position: new Vec3(0, 65, 0) },
        heldItem: slots[36],
        findBlock: () => ({ position: new Vec3(1, 63, 0) }),
        blockAt: () => ({ name: 'air' }),
        lookAt: async () => undefined,
        fish: async () => {
          if (catchSomething) slots[20] = { name: 'cod', count: (slots[20]?.count ?? 0) + 1, slot: 20 };
        },
      };
    };
    const ctx = (bot: any) => ({ bot, signal: new AbortController().signal, log: () => undefined });
    const empty = await fishSkill.run(ctx(fishBot(false)) as any, fishSkill.args.parse({ count: 1, timeoutSec: 15 }));
    expect(empty.status).toBe('failed');
    expect(empty.evidence.join(' ')).toMatch(/reeled in nothing/);
    const caught = await fishSkill.run(ctx(fishBot(true)) as any, fishSkill.args.parse({ count: 2, timeoutSec: 15 }));
    expect(caught.status).toBe('done');
    expect(caught.message).toMatch(/2 cod/);
    expect(inventoryGain({ cod: 1, fishing_rod: 1 }, { cod: 3, fishing_rod: 1 })).toEqual({ cod: 2 });
  }, 30000);
});
