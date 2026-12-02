import fs from 'fs';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import { BlueprintBlock, DesignSpec, compileDesign } from './design.js';

/**
 * Design library, schematic JSON importer, site survey, and post-build yield measurement
 * (ROADMAP.md Phase 6: farms, redstone machines, and site/yield verification).
 */

export interface SiteConditions {
  footprint: { dx: number; dy: number; dz: number };
  openSky?: boolean;
  minSolidFloorFraction?: number;
  standingOffset?: { dx: number; dy: number; dz: number };
}

export interface LibraryDesign {
  id: string;
  description: string;
  site: SiteConditions;
  operation: string;
  expectedYield: { item: string; minPerMinute: number; maxPerMinute: number };
  buildAt: (origin: { x: number; y: number; z: number }) => BlueprintBlock[];
}

function fromLayers(origin: { x: number; y: number; z: number }, layers: DesignSpec['layers']): BlueprintBlock[] {
  return compileDesign({ origin, layers });
}

export const DESIGN_LIBRARY: Record<string, LibraryDesign> = {
  crop_farm: {
    id: 'crop_farm',
    description: '5x5 bordered crop plot with center water source and chest',
    site: { footprint: { dx: 5, dy: 2, dz: 5 }, openSky: true, minSolidFloorFraction: 0.9 },
    operation: 'Till dirt inside the border with a hoe and plant wheat_seeds, carrots, or potatoes.',
    expectedYield: { item: 'wheat', minPerMinute: 1, maxPerMinute: 32 },
    buildAt: (origin) =>
      fromLayers(origin, [
        { kind: 'box', from: [0, 0, 0], to: [4, 0, 4], block: 'dirt', hollow: false },
        { kind: 'blocks', blocks: [{ dx: 2, dy: 0, dz: 2, block: 'water' }, { dx: 0, dy: 1, dz: 0, block: 'chest' }] },
      ]),
  },
  auto_smelter: {
    id: 'auto_smelter',
    description: 'Compact automatic smelter: output chest, furnace, top input hopper and chest',
    site: { footprint: { dx: 3, dy: 5, dz: 3 }, minSolidFloorFraction: 1.0 },
    operation: 'Load fuel into the furnace and raw ores or food into the top chest; smelted items land in the bottom chest.',
    expectedYield: { item: 'iron_ingot', minPerMinute: 4, maxPerMinute: 6 },
    buildAt: (origin) =>
      fromLayers(origin, [
        {
          kind: 'blocks',
          blocks: [
            { dx: 0, dy: 0, dz: 0, block: 'chest' },
            { dx: 0, dy: 1, dz: 0, block: 'hopper' },
            { dx: 0, dy: 2, dz: 0, block: 'furnace' },
            { dx: 0, dy: 3, dz: 0, block: 'hopper' },
            { dx: 0, dy: 4, dz: 0, block: 'chest' },
          ],
        },
      ]),
  },
  item_sorter: {
    id: 'item_sorter',
    description: 'Single-slice redstone item sorter with filter hopper, comparator, repeater and torch',
    site: { footprint: { dx: 4, dy: 4, dz: 3 }, minSolidFloorFraction: 1.0 },
    operation: 'Place 1 target item + 41 renamed filler items in the middle hopper and feed items into the top.',
    expectedYield: { item: 'sorted_item', minPerMinute: 60, maxPerMinute: 150 },
    buildAt: (origin) =>
      fromLayers(origin, [
        {
          kind: 'blocks',
          blocks: [
            { dx: 0, dy: 0, dz: 0, block: 'chest' },
            { dx: 1, dy: 0, dz: 0, block: 'stone' },
            { dx: 2, dy: 0, dz: 0, block: 'stone' },
            { dx: 1, dy: 1, dz: 0, block: 'redstone_torch' },
            { dx: 2, dy: 1, dz: 0, block: 'repeater' },
            { dx: 3, dy: 1, dz: 0, block: 'stone' },
            { dx: 0, dy: 1, dz: 0, block: 'hopper' },
            { dx: 0, dy: 2, dz: 0, block: 'hopper' },
            { dx: 1, dy: 2, dz: 0, block: 'comparator' },
            { dx: 2, dy: 2, dz: 0, block: 'redstone_wire' },
          ],
        },
      ]),
  },
  villager_breeder: {
    id: 'villager_breeder',
    description: 'Enclosed 5x5 villager breeding pen with 3 beds and composter',
    site: { footprint: { dx: 5, dy: 3, dz: 5 }, openSky: true, minSolidFloorFraction: 0.9 },
    operation: 'Move 2 villagers inside and toss bread/carrots; baby villagers appear when beds are unclaimed.',
    expectedYield: { item: 'villager', minPerMinute: 0.1, maxPerMinute: 1 },
    buildAt: (origin) =>
      fromLayers(origin, [
        { kind: 'box', from: [0, 0, 0], to: [4, 0, 4], block: 'oak_planks', hollow: false },
        { kind: 'box', from: [0, 1, 0], to: [4, 2, 4], block: 'oak_fence', hollow: true },
        { kind: 'box', from: [1, 1, 1], to: [3, 2, 3], block: 'air', hollow: false },
        {
          kind: 'blocks',
          blocks: [
            { dx: 2, dy: 1, dz: 0, block: 'oak_fence_gate' },
            { dx: 1, dy: 1, dz: 1, block: 'composter' },
            { dx: 3, dy: 1, dz: 1, block: 'white_bed' },
            { dx: 3, dy: 1, dz: 2, block: 'white_bed' },
            { dx: 3, dy: 1, dz: 3, block: 'white_bed' },
          ],
        },
      ]),
  },
  trading_hall: {
    id: 'trading_hall',
    description: '3-stall covered villager trading hall with lecterns',
    site: { footprint: { dx: 7, dy: 4, dz: 4 }, minSolidFloorFraction: 0.95 },
    operation: 'Place one villager in each stall behind its lectern to lock and trade enchanted books.',
    expectedYield: { item: 'emerald', minPerMinute: 1, maxPerMinute: 60 },
    buildAt: (origin) =>
      fromLayers(origin, [
        { kind: 'box', from: [0, 0, 0], to: [6, 0, 3], block: 'stone_bricks', hollow: false },
        { kind: 'box', from: [0, 1, 0], to: [6, 3, 3], block: 'stone_bricks', hollow: true },
        { kind: 'box', from: [1, 1, 0], to: [5, 2, 0], block: 'air', hollow: false },
        {
          kind: 'blocks',
          blocks: [
            { dx: 1, dy: 1, dz: 1, block: 'lectern' },
            { dx: 3, dy: 1, dz: 1, block: 'lectern' },
            { dx: 5, dy: 1, dz: 1, block: 'lectern' },
          ],
        },
      ]),
  },
  mob_drop_tower: {
    id: 'mob_drop_tower',
    description: 'Dark-room spawning chamber with collection base and standing spot',
    site: { footprint: { dx: 7, dy: 12, dz: 7 }, openSky: true, minSolidFloorFraction: 0.9, standingOffset: { dx: 3, dy: 1, dz: -2 } },
    operation: 'Wait at the standing spot 24 blocks from the dark chamber; collect drops from the base chest.',
    expectedYield: { item: 'gunpowder', minPerMinute: 1, maxPerMinute: 20 },
    buildAt: (origin) =>
      fromLayers(origin, [
        { kind: 'box', from: [0, 0, 0], to: [6, 0, 6], block: 'cobblestone', hollow: false },
        { kind: 'box', from: [0, 6, 0], to: [6, 10, 6], block: 'cobblestone', hollow: true },
        { kind: 'box', from: [2, 6, 2], to: [4, 6, 4], block: 'air', hollow: false },
        { kind: 'blocks', blocks: [{ dx: 3, dy: 1, dz: 3, block: 'chest' }] },
      ]),
  },
};

const LIBRARY_ALIASES: Record<string, string> = {
  automatic_smelter: 'auto_smelter',
};

export function getLibraryDesign(name: string): LibraryDesign | null {
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const resolved = LIBRARY_ALIASES[key] ?? key;
  return DESIGN_LIBRARY[resolved] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Schematic JSON importer
// ---------------------------------------------------------------------------------------------

const SchematicJsonSchema = z.object({
  blocks: z.array(
    z.object({
      dx: z.number().int(),
      dy: z.number().int(),
      dz: z.number().int(),
      block: z.string().min(1).transform((s) => s.trim().toLowerCase().replace(/^minecraft:/, '')),
    })
  ).min(1).max(10000),
});

export function parseSchematicJson(raw: unknown, origin: { x: number; y: number; z: number }): BlueprintBlock[] {
  const parsed = SchematicJsonSchema.parse(raw);
  return parsed.blocks
    .filter((b) => b.block !== 'air' && b.block !== 'cave_air' && b.block !== 'void_air')
    .map((b) => ({ x: origin.x + b.dx, y: origin.y + b.dy, z: origin.z + b.dz, block: b.block }))
    .sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
}

export function loadSchematicFile(filePath: string, origin: { x: number; y: number; z: number }): BlueprintBlock[] {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return parseSchematicJson(raw, origin);
}

// ---------------------------------------------------------------------------------------------
// Site survey & yield measurement
// ---------------------------------------------------------------------------------------------

export interface SurveyResult {
  ok: boolean;
  solidFloorFraction: number;
  hazards: number;
  skyClear: boolean;
  issues: string[];
}

export function surveySite(bot: Bot, site: SiteConditions, origin: { x: number; y: number; z: number }): SurveyResult {
  const issues: string[] = [];
  let totalFloor = 0;
  let solidFloor = 0;
  let hazards = 0;
  let skyClear = true;

  for (let dx = 0; dx < site.footprint.dx; dx++) {
    for (let dz = 0; dz < site.footprint.dz; dz++) {
      totalFloor++;
      const floor = bot.blockAt(new Vec3(origin.x + dx, origin.y - 1, origin.z + dz));
      if (floor && floor.boundingBox === 'block' && floor.name !== 'lava' && floor.name !== 'water') solidFloor++;
      for (let dy = 0; dy < site.footprint.dy; dy++) {
        const b = bot.blockAt(new Vec3(origin.x + dx, origin.y + dy, origin.z + dz));
        if (!b) continue;
        if (b.name === 'lava' || b.name === 'flowing_lava') hazards++;
      }
      if (site.openSky) {
        const top = bot.blockAt(new Vec3(origin.x + dx, origin.y + site.footprint.dy + 1, origin.z + dz));
        if (top && top.boundingBox === 'block') skyClear = false;
      }
    }
  }
  const frac = totalFloor > 0 ? solidFloor / totalFloor : 0;
  if (frac < (site.minSolidFloorFraction ?? 0.85)) {
    issues.push(`only ${Math.round(frac * 100)}% solid floor under footprint (need ${Math.round((site.minSolidFloorFraction ?? 0.85) * 100)}%)`);
  }
  if (hazards > 0) issues.push(`${hazards} lava block(s) inside build volume`);
  if (site.openSky && !skyClear) issues.push('sky above build footprint is obstructed');

  return { ok: issues.length === 0, solidFloorFraction: frac, hazards, skyClear, issues };
}

export interface YieldCheck {
  item: string;
  gained: number;
  ratePerMinute: number;
  withinExpectedRange: boolean;
}

export function evaluateYield(design: LibraryDesign, beforeCount: number, afterCount: number, elapsedMs: number): YieldCheck {
  const gained = Math.max(0, afterCount - beforeCount);
  const mins = Math.max(elapsedMs / 60000, 1 / 60);
  const ratePerMinute = gained / mins;
  const { item, minPerMinute, maxPerMinute } = design.expectedYield;
  return {
    item,
    gained,
    ratePerMinute,
    withinExpectedRange: ratePerMinute >= minPerMinute && ratePerMinute <= maxPerMinute,
  };
}
