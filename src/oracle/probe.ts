import { RconClient } from './rcon.js';
import { parseDataGetReply, SnbtValue } from './snbt.js';
import { shortId, statCriterion } from './files.js';

/** A player's state as the server sees it, read over RCON. */
export interface PlayerSnapshot {
  name: string;
  online: boolean;
  /** Item counts across inventory and equipment (armor, offhand), keyed by short id ("stone_pickaxe"). */
  items: Record<string, number>;
  /** What is worn or held, from the `equipment` compound: slot (head, chest, legs, feet, offhand, mainhand) -> short item id. */
  equipment?: Record<string, string>;
  pos?: [number, number, number];
  dimension?: string;
  health?: number;
  food?: number;
  /** Server-side breath ticks (300 when dry, <300 when underwater). */
  air?: number;
}

function addItem(items: Record<string, number>, entry: any): void {
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') return;
  const id = shortId(entry.id);
  const count = typeof entry.count === 'number' ? entry.count : 1;
  items[id] = (items[id] ?? 0) + count;
}

/** Counts items from the `Inventory` list and the `equipment` compound (1.21.5+ stores armor and offhand there). */
export function countItems(inventory: SnbtValue | null, equipment: SnbtValue | null): Record<string, number> {
  const items: Record<string, number> = {};
  if (Array.isArray(inventory)) for (const entry of inventory) addItem(items, entry);
  if (equipment && typeof equipment === 'object' && !Array.isArray(equipment)) {
    for (const entry of Object.values(equipment)) addItem(items, entry);
  }
  return items;
}

/** Slot -> short item id from the `equipment` compound (1.21.5+); empty slots are left out. */
export function parseEquipment(equipment: SnbtValue | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (equipment && typeof equipment === 'object' && !Array.isArray(equipment)) {
    for (const [slot, entry] of Object.entries(equipment)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as any).id === 'string') out[slot] = shortId((entry as any).id);
    }
  }
  return out;
}

/**
 * A player's main hand: the `Inventory` entry in the selected hotbar slot. Players keep it there, not in the
 * `equipment` compound (which holds armor and the off hand), so an equipment check on "mainhand" read it as empty.
 */
export function mainHandFrom(inventory: SnbtValue | null, selectedSlot: SnbtValue | null): string | undefined {
  const sel = Number(typeof selectedSlot === 'string' ? selectedSlot.replace(/[bsl]$/i, '') : selectedSlot);
  if (!Array.isArray(inventory) || !Number.isInteger(sel)) return undefined;
  for (const entry of inventory) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = (entry as any).Slot;
    const slot = Number(typeof raw === 'string' ? raw.replace(/[bsl]$/i, '') : raw);
    if (slot === sel && typeof (entry as any).id === 'string') return shortId((entry as any).id);
  }
  return undefined;
}

async function dataGet(rcon: RconClient, name: string, path: string): Promise<SnbtValue | null> {
  const reply = await rcon.command(`data get entity ${name} ${path}`);
  if (/No entity was found/i.test(reply)) throw new OfflineError(name);
  if (/Found no elements matching/i.test(reply)) return null;
  return parseDataGetReply(reply);
}

class OfflineError extends Error {
  constructor(name: string) {
    super(`${name} is not online`);
  }
}

export async function snapshotPlayer(rcon: RconClient, name: string): Promise<PlayerSnapshot> {
  try {
    const inventory = await dataGet(rcon, name, 'Inventory');
    const equipment = await dataGet(rcon, name, 'equipment');
    const pos = await dataGet(rcon, name, 'Pos');
    const dimension = await dataGet(rcon, name, 'Dimension');
    const health = await dataGet(rcon, name, 'Health');
    const food = await dataGet(rcon, name, 'foodLevel');
    const air = await dataGet(rcon, name, 'Air');
    const selected = await dataGet(rcon, name, 'SelectedItemSlot');
    const worn = parseEquipment(equipment);
    const hand = worn.mainhand ?? mainHandFrom(inventory, selected);
    return {
      name,
      online: true,
      items: countItems(inventory, equipment),
      equipment: hand ? { ...worn, mainhand: hand } : worn,
      pos: Array.isArray(pos) ? (pos.map(Number) as [number, number, number]) : undefined,
      dimension: typeof dimension === 'string' ? dimension : undefined,
      health: typeof health === 'number' ? health : undefined,
      food: typeof food === 'number' ? food : undefined,
      air: typeof air === 'number' ? air : undefined,
    };
  } catch (err) {
    if (err instanceof OfflineError) return { name, online: false, items: {} };
    throw err;
  }
}

/** Live advancement check through a target selector. Only works while the player is online. */
export async function hasAdvancement(rcon: RconClient, name: string, advancementId: string): Promise<boolean> {
  const id = advancementId.includes(':') ? advancementId : `minecraft:${advancementId}`;
  const reply = await rcon.command(`execute if entity @a[name=${name},advancements={${id}=true}]`);
  return /Test passed/.test(reply);
}

/** Creates a scoreboard objective that counts a stat from now on. Returns the objective name. */
export async function trackStat(rcon: RconClient, index: number, statKey: string): Promise<string> {
  const objective = `bo_s${index}`;
  const reply = await rcon.command(`scoreboard objectives add ${objective} ${statCriterion(statKey)}`);
  if (!/Created new objective|already exists/i.test(reply)) {
    throw new Error(`Could not track stat ${statKey}: ${reply}`);
  }
  return objective;
}

export async function readScore(rcon: RconClient, name: string, objective: string): Promise<number> {
  const reply = await rcon.command(`scoreboard players get ${name} ${objective}`);
  const match = reply.match(/ has (-?\d+) \[/);
  return match ? parseInt(match[1], 10) : 0;
}

export async function onlinePlayers(rcon: RconClient): Promise<string[]> {
  const reply = await rcon.command('list');
  const match = reply.match(/online:\s*(.*)$/);
  if (!match || !match[1].trim()) return [];
  return match[1].split(',').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// World checks: blocks, regions and containers. All read-only queries; none of them changes the
// world or prints to the server log, so they never count as assistance.
// ---------------------------------------------------------------------------------------------

export class ProbeError extends Error {}

/** A dimension id with its namespace ("the_end" -> "minecraft:the_end"). */
export function dimensionId(dim: string): string {
  return dim.includes(':') ? dim : `minecraft:${dim}`;
}

/** "execute in <dim> " for a check in another dimension, or "execute " for the one the console runs in (the overworld). */
function executeIn(dim?: string): string {
  return dim ? `execute in ${dimensionId(dim)} ` : 'execute ';
}

/** True if the block at x y z matches `spec`: a block id, optionally with states ("oak_stairs[facing=north]"), or a tag ("#minecraft:logs"). */
export async function testBlock(rcon: RconClient, x: number, y: number, z: number, spec: string, dim?: string): Promise<boolean> {
  const block = spec.startsWith('#') || spec.includes(':') ? spec : `minecraft:${spec}`;
  const reply = await rcon.command(`${executeIn(dim)}if block ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)} ${block}`);
  if (/Test passed/i.test(reply)) return true;
  if (/Test failed/i.test(reply)) return false;
  throw new ProbeError(`Block check for ${spec} at ${x} ${y} ${z} failed: ${reply.trim() || '(no reply)'}`);
}

/** Largest region the oracle will check block by block. */
export const MAX_REGION_VOLUME = 32768;

/** Counts blocks in the box (inclusive corners) that match `spec`, and the box's volume. */
export async function countRegion(
  rcon: RconClient,
  from: [number, number, number],
  to: [number, number, number],
  spec: string,
  dim?: string
): Promise<{ matching: number; volume: number }> {
  const lo = [0, 1, 2].map((i) => Math.floor(Math.min(from[i], to[i])));
  const hi = [0, 1, 2].map((i) => Math.floor(Math.max(from[i], to[i])));
  const volume = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
  if (volume > MAX_REGION_VOLUME) throw new ProbeError(`Region of ${volume} blocks is larger than the ${MAX_REGION_VOLUME} the oracle checks.`);
  let matching = 0;
  for (let x = lo[0]; x <= hi[0]; x++) {
    for (let y = lo[1]; y <= hi[1]; y++) {
      for (let z = lo[2]; z <= hi[2]; z++) {
        if (await testBlock(rcon, x, y, z, spec, dim)) matching++;
      }
    }
  }
  return { matching, volume };
}

/** Counts entities of `type` within `radius` blocks of `(x, y, z)` using `execute if entity`. */
export async function countEntities(rcon: RconClient, type: string, x: number, y: number, z: number, radius: number, dim?: string): Promise<number> {
  const id = type.includes(':') ? type : `minecraft:${type}`;
  const reply = await rcon.command(`${executeIn(dim)}if entity @e[type=${id},x=${x},y=${y},z=${z},distance=..${radius}]`);
  const passed = reply.match(/Test passed,\s*count:\s*(\d+)/i);
  if (passed) return parseInt(passed[1], 10);
  if (/Test passed/i.test(reply)) return 1;
  if (/Test failed/i.test(reply)) return 0;
  throw new ProbeError(`Entity count check for ${type} failed: ${reply.trim() || '(no reply)'}`);
}

/** Item counts in a container block (chest, barrel, furnace...), or null if there is no container there. */
export async function containerItems(rcon: RconClient, x: number, y: number, z: number, dim?: string): Promise<Record<string, number> | null> {
  const at = `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`;
  const run = dim ? `${executeIn(dim)}run ` : '';
  const reply = await rcon.command(`${run}data get block ${at} Items`);
  if (/not a block entity|Found no elements matching/i.test(reply)) {
    // A container that exists but is empty has no Items list.
    const exists = await rcon.command(`${run}data get block ${at}`);
    return /has the following block data/i.test(exists) ? {} : null;
  }
  const items = parseDataGetReply(reply);
  if (items === null) throw new ProbeError(`Could not read container at ${at}: ${reply.trim()}`);
  return countItems(items, null);
}

/**
 * The NBT at `path` in the block entity at x y z, or null when the block has no such data (no block entity there, or
 * nothing at that path). Read-only: `data get` does not change the world or print to the server log.
 */
export async function readBlockData(rcon: RconClient, x: number, y: number, z: number, path: string, dim?: string): Promise<SnbtValue | null> {
  const run = dim ? `${executeIn(dim)}run ` : '';
  const reply = await rcon.command(`${run}data get block ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)} ${path}`);
  if (/not a block entity|Found no elements matching/i.test(reply)) return null;
  const value = parseDataGetReply(reply);
  if (value === null) throw new ProbeError(`Could not read block data ${path} at ${x} ${y} ${z}: ${reply.trim()}`);
  return value;
}

/** The NBT at `path` on the one entity `selector` picks, or null when there is no such entity or no data at that path. */
export async function readEntityData(rcon: RconClient, selector: string, path: string, dim?: string): Promise<SnbtValue | null> {
  const run = dim ? `${executeIn(dim)}run ` : '';
  const reply = await rcon.command(`${run}data get entity ${selector} ${path}`);
  if (/No entity was found|Found no elements matching/i.test(reply)) return null;
  const value = parseDataGetReply(reply);
  if (value === null) throw new ProbeError(`Could not read entity data ${path} on ${selector}: ${reply.trim()}`);
  return value;
}

/**
 * Distance from `pos` to the nearest structure of this id or tag ("village", "#minecraft:village", "stronghold"), from
 * the server's own `locate`; null when the server finds none nearby. Read-only.
 */
export async function locateStructure(rcon: RconClient, structure: string, pos: [number, number, number], dim?: string): Promise<number | null> {
  const id = structure.startsWith('#') ? (structure.includes(':') ? structure : `#minecraft:${structure.slice(1)}`) : structure.includes(':') ? structure : `minecraft:${structure}`;
  const reply = await rcon.command(`${executeIn(dim)}positioned ${pos.map((n) => n.toFixed(1)).join(' ')} run locate structure ${id}`);
  return parseLocateReply(reply);
}

/** How many blocks matching `spec` (an id or a tag) lie within `radius` of `pos`, in all three dimensions. */
export async function countBlocksNear(rcon: RconClient, spec: string, radius: number, pos: [number, number, number], dim?: string): Promise<number> {
  const id = spec.startsWith('#') ? (spec.includes(':') ? spec : `#minecraft:${spec.slice(1)}`) : spec.includes(':') ? spec : `minecraft:${spec}`;
  const [bx, by, bz] = pos.map((n) => Math.floor(n));
  let n = 0;
  for (let dx = -radius; dx <= radius; dx++)
    for (let dy = -radius; dy <= radius; dy++)
      for (let dz = -radius; dz <= radius; dz++) {
        const reply = await rcon.command(`${executeIn(dim)}if block ${bx + dx} ${by + dy} ${bz + dz} ${id}`);
        if (/Test passed/i.test(reply)) n++;
      }
  return n;
}

/** "The nearest minecraft:village_plains is at [120, ~, -48] (131 blocks away)" -> 131; "Could not find ..." -> null. */
export function parseLocateReply(reply: string): number | null {
  const m = reply.match(/\((\d+) blocks? away\)/);
  if (m) return parseInt(m[1], 10);
  if (/Could not find/i.test(reply)) return null;
  throw new ProbeError(`Unexpected locate reply: ${reply.trim() || '(no reply)'}`);
}
