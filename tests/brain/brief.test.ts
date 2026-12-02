import { afterEach, describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { userBrief } from '../../src/brain/brief.js';
import { PlacesMemory, setActivePlaces } from '../../src/memory/places.js';
import { closeContainer, containerCounts } from '../../src/skills/container_io.js';

const state = { task: 'make a stone sword', trigger: 'start', notes: '', lastSteps: [], journal: [], callsUsed: 0, callBudget: 20 };

function fakeBot(): any {
  return {
    registry: { blocksByName: {}, itemsByName: {} },
    inventory: { items: () => [], slots: [] },
    entity: { position: new Vec3(0, 64, 0) },
    entities: {},
    health: 20,
    food: 20,
    game: { dimension: 'overworld' },
    time: { timeOfDay: 1000 },
    findBlocks: () => [],
    findBlock: () => null,
    blockAt: () => null,
    closeWindow: () => undefined,
    once: () => undefined,
    removeListener: () => undefined,
  };
}

afterEach(() => setActivePlaces(null));

describe('brief', () => {
  it('brief lists remembered chests with contents', () => {
    let now = 1_000_000;
    const places = new PlacesMemory(undefined, { now: () => now });
    setActivePlaces(places);
    places.noteContainer({ x: 10.4, y: 64, z: 3.9 }, 'chest', { cobblestone: 40, oak_log: 8, stick: 0 });
    places.noteContainer({ x: -5, y: 63, z: 0 }, 'barrel', {});
    places.noteContainer({ x: 500, y: 64, z: 500 }, 'chest', { diamond: 3 });
    now += 5 * 60000;
    const brief = userBrief(fakeBot(), state);
    expect(brief).toMatch(/KNOWN CHESTS/);
    expect(brief).toContain('- barrel at -5 63 0 (5 blocks away, seen 5 min ago): empty');
    expect(brief).toContain('- chest at 10 64 3 (10 blocks away, seen 5 min ago): 40 cobblestone, 8 oak_log');
    // A chest 700 blocks off is not worth a line; a counted-out stack is not listed.
    expect(brief).not.toContain('diamond');
    expect(brief).not.toContain('stick');
  });

  it('leaves the section out with nothing remembered', () => {
    setActivePlaces(new PlacesMemory());
    expect(userBrief(fakeBot(), state)).not.toMatch(/KNOWN CHESTS/);
  });

  it('closing a container records what is in it against its block', async () => {
    const places = new PlacesMemory();
    setActivePlaces(places);
    const slot = (name: string, count: number) => ({ name, count, type: 1 });
    const win: any = { inventoryStart: 27, inventoryEnd: 63, slots: [slot('bread', 5), null, slot('bread', 3), slot('iron_ingot', 2)], selectedItem: null };
    Object.defineProperty(win, '__containerAt', { value: { pos: new Vec3(4, 70, -2), block: 'chest' } });
    win.slots[30] = slot('dirt', 64); // the player's own inventory part: not the chest's
    expect(containerCounts(win)).toEqual({ bread: 8, iron_ingot: 2 });
    const bot = fakeBot();
    bot.currentWindow = win;
    bot.inventory.slots = [];
    // settleInventory may wait on the client; give it what it reads.
    await closeContainer(bot, win).catch(() => undefined);
    expect(places.containersNear({ x: 4, y: 70, z: -2 }, 1)).toMatchObject([{ x: 4, y: 70, z: -2, block: 'chest', items: { bread: 8, iron_ingot: 2 } }]);
  });

  it('keeps at most 32 containers, dropping the oldest look first', () => {
    let now = 0;
    const places = new PlacesMemory(undefined, { now: () => ++now });
    for (let i = 0; i < 40; i++) places.noteContainer({ x: i, y: 64, z: 0 }, 'chest', { stone: i + 1 });
    const kept = places.containersNear({ x: 0, y: 64, z: 0 }, 1000);
    expect(kept).toHaveLength(32);
    expect(kept.some((c) => c.x < 8)).toBe(false);
  });
});
