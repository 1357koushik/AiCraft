import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { buildSkill, chunkShortfall } from '../../src/skills/build.js';

const ctx = (bot: any) => ({ bot, signal: new AbortController().signal, log: () => undefined });
/** A line of `n` stone blocks along x at y 64: an explicit blueprint, built in this order. */
const line = (n: number) => ({ blocks: Array.from({ length: n }, (_, i) => ({ x: i, y: 64, z: 0, block: 'stone' })), chunkSize: 16 });

function fakeBot(stone: number, opts: { chests?: Vec3[] } = {}): any {
  const slots: any[] = [];
  if (stone) slots[10] = { name: 'stone', count: stone, slot: 10 };
  return {
    registry: { itemsByName: { stone: { id: 1 } }, blocksByName: { stone: { id: 1, name: 'stone' }, chest: { id: 54, name: 'chest' } } },
    inventory: { items: () => slots.filter(Boolean), slots },
    blockAt: () => ({ name: 'air' }),
    entities: {},
    entity: { position: new Vec3(0, 64, 0) },
    findBlocks: () => opts.chests ?? [],
  };
}

describe('build materials, chunk by chunk', () => {
  it('starts with materials for one chunk only, and says what the whole build still needs', () => {
    expect(buildSkill.check(ctx(fakeBot(16)), buildSkill.args.parse(line(40)))).toEqual({ ok: true });
    const short = buildSkill.check(ctx(fakeBot(10)), buildSkill.args.parse(line(40))) as any;
    expect(short).toMatchObject({ ok: false, cause: 'missing_item' });
    expect(short.message).toMatch(/next chunk: 6 stone/);
    expect(short.message).toMatch(/whole build still needs 30 stone/);
  });

  it('may start short when a chest nearby can restock it between chunks', () => {
    expect(buildSkill.check(ctx(fakeBot(0, { chests: [new Vec3(3, 64, 3)] })), buildSkill.args.parse(line(40)))).toEqual({ ok: true });
    // Named chests count too, even with none around.
    expect(buildSkill.check(ctx(fakeBot(0)), buildSkill.args.parse({ ...line(40), chests: [{ x: 9, y: 64, z: 9 }] }))).toEqual({ ok: true });
  });

  it('works out the next chunk\'s shortfall from what is held', () => {
    const pending = line(40).blocks;
    expect(chunkShortfall(pending, 16, { stone: 20 })).toEqual({});
    expect(chunkShortfall(pending, 16, { stone: 5 })).toEqual({ stone: 11 });
    expect(chunkShortfall(pending.slice(30), 16, {})).toEqual({ stone: 10 });
  });

  it('keeps the explicit block list capped, but not a compiled design', () => {
    expect(() => buildSkill.args.parse(line(2049))).toThrow();
    expect(() => buildSkill.args.parse({ design: { origin: { x: 0, y: 64, z: 0 }, layers: [{ kind: 'box', from: [0, 0, 0], to: [19, 9, 19], block: 'stone' }] }, maxBlocks: 4000 })).not.toThrow();
  });
});
