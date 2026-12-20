import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('gameplay invariant audits', () => {
  it('equips the fastest tool before direct bot.dig() calls in core digging skills', () => {
    const files: Array<{ path: string; pattern: RegExp }> = [
      { path: 'src/skills/obsidian.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/obtain.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/portal.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/void_bridge.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/dig_stairs.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/hunt.ts', pattern: /bot\.dig\(/g },
    ];
    const equipRe = /equipFastest|bot\.equip\(|holdPickaxe|bestTool/;
    const missing: string[] = [];
    for (const { path, pattern } of files) {
      const lines = read(path).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!pattern.test(lines[i])) continue;
        pattern.lastIndex = 0;
        const context = lines.slice(Math.max(0, i - 6), i).join('\n');
        if (!equipRe.test(context)) missing.push(`${path}:${i + 1}: ${lines[i].trim()}`);
      }
    }
    expect(missing, `Direct bot.dig() calls without nearby tool equip:\n${missing.join('\n')}`).toEqual([]);
  });

  it('keeps a timeout guard around bot.placeBlock in place.ts', () => {
    const src = read('src/skills/place.ts');
    const idx = src.indexOf('bot.placeBlock(');
    expect(idx).toBeGreaterThan(-1);
    const window = src.slice(Math.max(0, idx - 250), idx + 300);
    expect(window).toMatch(/Promise\.race/);
    expect(window).toMatch(/setTimeout/);
  });

  it('checks bed crafting and sleeping before walling up in shelter.ts', () => {
    const src = read('src/skills/shelter.ts');
    const sleepIdx = src.indexOf('trySleepThroughNight(');
    const wallIdx = src.indexOf('runShelter(');
    expect(sleepIdx).toBeGreaterThan(-1);
    expect(wallIdx).toBeGreaterThan(-1);
    expect(sleepIdx).toBeLessThan(wallIdx);
    expect(src).toMatch(/craftableBedColor\(/);
  });

  it('crafts a boat from held planks or logs when wide water is ahead', async () => {
    const { craftableBoatName } = await import('../../src/skills/boat.js');
    expect(craftableBoatName({ oak_planks: 5 })).toBe('oak_boat');
    expect(craftableBoatName({ spruce_planks: 4 })).toBeNull();
    expect(craftableBoatName({ birch_log: 2 })).toBe('birch_boat');
    expect(craftableBoatName({ oak_log: 1 })).toBeNull();
    expect(craftableBoatName({ crimson_planks: 8 })).toBeNull();
    expect(craftableBoatName({ bamboo_planks: 5 })).toBe('bamboo_raft');
  });
});
