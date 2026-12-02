import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it } from 'vitest';
import { placesCount, validateEvents } from '../../src/harness/judged_run.js';
import { PlacesMemory } from '../../src/memory/places.js';
import { Companion } from '../../src/companion/companion.js';
import { buildRegistry } from '../../src/skills/registry.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fakeBot(): any {
  const bot: any = new EventEmitter();
  bot.username = 'dragonai';
  bot.chat = () => undefined;
  bot.inventory = { slots: new Array(46).fill(null), selectedItem: null, items: () => [] };
  bot.entity = { position: new Vec3(0, 64, 0) };
  bot.health = 20;
  bot.game = { dimension: 'overworld' };
  bot.time = { timeOfDay: 1000, day: 1 };
  return bot;
}

describe('restarting the bot mid-run (build-2)', () => {
  it('accepts a restart event alongside server commands, and nothing else', () => {
    expect(validateEvents([{ at: 60, restart: true }, { at: 5, command: 'time set night' }])).toEqual([{ at: 60, restart: true }, { at: 5, command: 'time set night' }]);
    expect(() => validateEvents([{ at: 60, restart: 'yes' }])).toThrow(/restart: true/);
    expect(() => validateEvents([{ at: 60, restart: true, command: 'x' }])).toThrow(/restart: true/);
  });

  it('restart rebuilds PlacesMemory from file, not reused', () => {
    const file = path.join(tmp(), 'places.json');
    const before = new PlacesMemory(file);
    before.setNamed('base', { x: 10, y: 64, z: -3 });
    before.see('iron_ore', { x: 40, y: 20, z: 5 }, 'iron_ore');
    before.noteContainer({ x: 1, y: 64, z: 1 }, 'chest', { bread: 3 });
    // What the restart does: save, drop the object, build a new one from the file.
    before.save();
    const after = new PlacesMemory(file);
    expect(after).not.toBe(before);
    expect(after.getNamed('base')).toMatchObject({ x: 10, y: 64, z: -3 });
    expect(placesCount(after)).toBe(3);
    // Something only in the old object's memory (never saved) does not come back.
    before.setNamed('unsaved', { x: 0, y: 0, z: 0 });
    expect(new PlacesMemory(file).getNamed('unsaved')).toBeNull();
  });

  it('restart event recreates companion from disk', async () => {
    const stateFile = path.join(tmp(), 'companion_state.json');
    const registry = buildRegistry();
    const brain = async (o: any) => {
      while (!o.signal.aborted) await new Promise((r) => setTimeout(r, 10));
      return { outcome: 'cancelled', message: '', calls: 0, inputTokens: 0, outputTokens: 0, llmMs: 0, steps: [], notes: '' } as any;
    };
    const first = new Companion({ bot: fakeBot(), owners: ['Owner'], registry, llm: {} as any, log: () => undefined, brain, stateFile });
    first.start();
    first.submit('give me 2 oak logs', 'Owner');
    first.submit('build a pillar at 104 121 96', 'Owner');
    await new Promise((r) => setTimeout(r, 100));
    // The restart's first half: the old companion saves and goes.
    await first.shutdown();
    // The second half: a new companion, new bot, nothing carried over in memory.
    const second = new Companion({ bot: fakeBot(), owners: ['Owner'], registry, llm: {} as any, log: () => undefined, brain, stateFile });
    expect(second).not.toBe(first);
    expect(second.restored.queue).toBe(2);
    expect(second.snapshotState().queue.map((t) => t.text)).toEqual(['give me 2 oak logs', 'build a pillar at 104 121 96']);
  });
});

describe('verdicts record their code', () => {
  it('reads the commit once and says whether tracked files differ from it', async () => {
    const { codeVersion } = await import('../../src/harness/judged_run.js');
    const v = codeVersion();
    expect(v.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(typeof v.dirty).toBe('boolean');
    expect(codeVersion()).toBe(v);
  });
});
