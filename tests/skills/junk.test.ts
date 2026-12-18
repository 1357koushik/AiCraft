import { describe, it, expect } from 'vitest';
import { junkToDrop, redundantGear } from '../../src/skills/junk.js';

describe('junk', () => {
  it('drops low-value blocks down to the kept amounts, never gravel, flint or what is being fetched', () => {
    const counts = { cobblestone: 150, cobbled_deepslate: 200, andesite: 40, dirt: 20, gravel: 30, flint: 2, diamond: 3 };
    expect(junkToDrop(counts)).toEqual({ cobblestone: 86, cobbled_deepslate: 168, andesite: 40, dirt: 4 });
    expect(junkToDrop(counts, ['cobbled_deepslate'])).toEqual({ cobblestone: 86, andesite: 40, dirt: 4 });
  });
  it('drops gear held twice over, keeping one spare shield and the first furnace and table', () => {
    const counts = { iron_helmet: 1, iron_boots: 1, golden_helmet: 1, wooden_pickaxe: 1, stone_pickaxe: 1, diamond_pickaxe: 1, furnace: 2, crafting_table: 1, shield: 3 };
    expect(redundantGear(counts, ['iron_helmet', 'iron_boots', 'iron_chestplate'], 'shield')).toEqual({ iron_helmet: 1, iron_boots: 1, wooden_pickaxe: 1, stone_pickaxe: 1, furnace: 1, shield: 2 });
  });
  it('keeps the only pickaxes and shields when nothing better is held', () => {
    expect(redundantGear({ wooden_pickaxe: 1, stone_pickaxe: 1, shield: 1 }, [], null)).toEqual({});
  });
  it('drops surface clutter like wildflowers, kelp and seagrass while keeping gravel and food', () => {
    expect(junkToDrop({ wildflowers: 4, poppy: 2, kelp: 5, seagrass: 3, gravel: 5, porkchop: 8 })).toEqual({
      wildflowers: 4,
      poppy: 2,
      kelp: 5,
      seagrass: 3,
    });
  });
  it('drops saplings, wool, spider eyes, feathers and lapis unless spared', () => {
    expect(junkToDrop({ oak_sapling: 2, spider_eye: 1, gray_wool: 1, lapis_lazuli: 5, feather: 9, diamond: 3 })).toEqual({
      oak_sapling: 2,
      spider_eye: 1,
      gray_wool: 1,
      lapis_lazuli: 5,
      feather: 9,
    });
    expect(junkToDrop({ feather: 9, oak_sapling: 2 }, ['feather'])).toEqual({ oak_sapling: 2 });
  });
});
