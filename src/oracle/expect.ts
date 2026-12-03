import { shortId } from './files.js';
import type { SnbtValue } from './snbt.js';

/** Slots of the `equipment` compound the server stores for a player (1.21.5+). */
export const EQUIPMENT_SLOTS = ['head', 'chest', 'legs', 'feet', 'offhand', 'mainhand'] as const;
export type EquipmentSlotName = (typeof EQUIPMENT_SLOTS)[number];

/**
 * What a task must achieve, stated in terms the server can confirm.
 * Every field is optional; all given fields must hold.
 */
export interface TaskExpectations {
  /** Bot's item counts (inventory + equipment), e.g. { stone_pickaxe: ">=1" }. */
  inventory?: Record<string, string>;
  /** Advancements the bot must have, e.g. ["story/upgrade_tools"]. */
  advancements?: string[];
  /** Stat increases during the run, e.g. { "crafted:stone_pickaxe": ">=1" }. */
  stats?: Record<string, string>;
  /** Dimension the bot must end in, e.g. "minecraft:the_nether". */
  dimension?: string;
  /** Most deaths allowed during the run (default: unlimited). */
  maxDeaths?: number;
  /**
   * Blocks that must be in place: id, id with states ("oak_stairs[facing=north]"), or a tag ("#minecraft:logs").
   * World checks take an optional `dimension` ("the_end", "the_nether"); without one they look in the overworld.
   */
  blocks?: Array<{ x: number; y: number; z: number; block: string; dimension?: string }>;
  /** Boxes (inclusive corners) where every block (mode "all", default) or no block (mode "none") matches `block`. */
  regions?: Array<{ from: [number, number, number]; to: [number, number, number]; block: string; mode?: 'all' | 'none'; dimension?: string }>;
  /** Container blocks that must hold these item counts, e.g. { x, y, z, items: { iron_ingot: ">=20" } }. */
  containers?: Array<{ x: number; y: number; z: number; items: Record<string, string>; dimension?: string }>;
  /** Entity counts near a point, e.g. { type: "iron_golem", x, y, z, radius: 16, count: ">=3" }. */
  entities?: Array<{ type: string; x: number; y: number; z: number; radius: number; count: string; dimension?: string }>;
  /** NBT in a block entity, e.g. a beacon's { path: "primary_effect", equals: "minecraft:speed" } or a lectern's { path: "Page", compare: ">=1" }. */
  blockData?: BlockDataCheck[];
  /**
   * NBT on an entity: the one `selector` picks (a player name, or "@e[...]"), or the nearest of `type` within `near`.
   * e.g. { selector: "dragonai", path: "RootVehicle", exists: true } for a bot riding something.
   */
  entityData?: EntityDataCheck[];
  /** The bot must end within `range` blocks of the nearest structure of this id or tag ("village", "stronghold"), per the server's locate. */
  nearStructure?: { structure: string; range: number };
  /**
   * At least `min` (default 1) blocks matching `block` (an id or a tag such as "#minecraft:stone_bricks") within
   * `radius` blocks of where the bot ends, in all three dimensions, read by `execute if block` around it. Proves the
   * bot is at a structure, not on the surface above it (`nearStructure` is horizontal only).
   */
  nearBlocks?: { block: string; radius: number; min?: number };
  /**
   * Checks on the test setup itself, run `afterSec` after measuring starts (a pen door that should be open by then).
   * A failure means the test, not the bot, went wrong: the run is an ERROR, which the matrix labels Harness.
   */
  harnessChecks?: Array<{ afterSec: number; blocks?: TaskExpectations['blocks']; blockData?: BlockDataCheck[] }>;
  /** The bot must end within `range` blocks of this point (read from the server's position data). */
  near?: { x: number; y: number; z: number; range: number };
  /** The owner's item counts (inventory + equipment) read from the server, e.g. { oak_log: ">=5" }. Needs a task owner. */
  ownerInventory?: Record<string, string>;
  /**
   * The bot must have been within `range` blocks of the owner in at least `minFraction` (default 0.8) of the polls
   * made during the measured window. With `lastSeconds`, only the polls of the final that-many seconds count.
   */
  nearOwner?: { range: number; minFraction?: number; lastSeconds?: number };
  /**
   * Most damage the owner may take during the measured window, in hit points (2 = one heart). Read from the owner's
   * `minecraft:custom` `minecraft:damage_taken` stat, which the server counts in tenths of a hit point (a zombie
   * hit of 3 hp adds 30), so the raw value is divided by 10 here. Needs a task owner.
   */
  ownerDamageTakenMax?: number;
  /**
   * What the server says the bot wears, read from `data get entity <bot> equipment`: slot -> item id, with slots
   * head, chest, legs, feet, offhand (and mainhand). Use "none" for a slot that must be empty.
   */
  equipment?: Partial<Record<EquipmentSlotName, string>>;
  /** The world's time of day at the end (`time query daytime`, 0..23999; 0 is sunrise), compared with e.g. "<2000". */
  daytime?: string;
  /** The bot's food bar at the end (`foodLevel`, 0..20), compared with e.g. ">=14". */
  food?: string;
}

/** How a piece of NBT is judged: equal to a value, a comparison on a number, or there at all. With none of these: exists. */
export interface DataMatch {
  path: string;
  equals?: string | number | boolean;
  compare?: string;
  exists?: boolean;
}
export type BlockDataCheck = DataMatch & { x: number; y: number; z: number; dimension?: string };
export type EntityDataCheck = DataMatch & { selector?: string; type?: string; near?: { x: number; y: number; z: number; radius: number }; dimension?: string };

/** One poll's distance between the bot and the owner (null when either was offline or had no position). */
export interface OwnerDistanceSample {
  /** Epoch ms of the poll. */
  t: number;
  d: number | null;
}

/** Results of the world checks, gathered by the session from RCON. */
export interface WorldEvidence {
  blocks: boolean[];
  regions: Array<{ matching: number; volume: number }>;
  /** null when there is no container at that spot. */
  containers: Array<Record<string, number> | null>;
  entities?: number[];
  /** Value at each blockData path (null: not there). */
  blockData?: Array<SnbtValue | null>;
  entityData?: Array<SnbtValue | null>;
}

export interface Evidence {
  items: Record<string, number>;
  advancements: Set<string>;
  statDeltas: Record<string, number>;
  dimension?: string;
  deaths: number;
  world?: WorldEvidence;
  pos?: [number, number, number];
  /** The owner's server-side item counts, when an owner is in the run and online. */
  ownerItems?: Record<string, number>;
  /** Bot-to-owner distances from every poll of the measured window. */
  ownerDistances?: OwnerDistanceSample[];
  /** Damage the owner took during the measured window, in hit points (the stat's raw value / 10). */
  ownerDamageTaken?: number;
  /** What the bot wears, slot -> short item id; empty slots are absent. */
  equipment?: Record<string, string>;
  /** The world's `time query daytime` (0..23999), read over RCON. */
  daytime?: number;
  /** The bot's `foodLevel` (0..20), read over RCON. */
  food?: number;
  /** Expected advancements the bot already had when measuring started; they cannot count for this run. */
  advancementsAtStart?: Set<string>;
  /** Blocks to the nearest structure asked for (null: the server found none nearby). */
  structureDistance?: number | null;
  /** How many blocks matched `nearBlocks` around the bot's end position. */
  nearBlocksCount?: number;
}

export interface CheckResult {
  check: string;
  expected: string;
  actual: string;
  ok: boolean;
  source: string;
}

export interface Comparison {
  op: '>=' | '<=' | '==' | '>' | '<';
  value: number;
}

export function parseComparison(text: string): Comparison {
  const match = String(text).trim().match(/^(>=|<=|==|=|>|<)?\s*(-?\d+)$/);
  if (!match) throw new Error(`Invalid comparison "${text}" (use e.g. ">=3", "==1", "5")`);
  const op = (match[1] === '=' ? '==' : match[1] ?? '>=') as Comparison['op'];
  return { op, value: parseInt(match[2], 10) };
}

export function compare(actual: number, c: Comparison): boolean {
  switch (c.op) {
    case '>=':
      return actual >= c.value;
    case '<=':
      return actual <= c.value;
    case '==':
      return actual === c.value;
    case '>':
      return actual > c.value;
    case '<':
      return actual < c.value;
  }
}

/** Throws if the expectations are malformed, so a bad task file fails before the run starts. */
export function validateExpectations(expect: TaskExpectations): void {
  for (const value of Object.values(expect.inventory ?? {})) parseComparison(value);
  for (const [key, value] of Object.entries(expect.stats ?? {})) {
    if (!/^[a-z_]+:[a-z0-9_./]+$/.test(key)) throw new Error(`Invalid stat key "${key}" (use e.g. "crafted:stone_pickaxe")`);
    parseComparison(value);
  }
  for (const value of Object.values(expect.ownerInventory ?? {})) parseComparison(value);
  for (const [slot, item] of Object.entries(expect.equipment ?? {})) {
    if (!(EQUIPMENT_SLOTS as readonly string[]).includes(slot)) throw new Error(`Invalid equipment slot "${slot}" (use ${EQUIPMENT_SLOTS.join(', ')})`);
    if (typeof item !== 'string' || !item) throw new Error(`Equipment ${slot} needs an item id or "none"`);
  }
  if (expect.daytime !== undefined) parseComparison(expect.daytime);
  if (expect.food !== undefined) parseComparison(expect.food);
  for (const e of expect.entities ?? []) parseComparison(e.count);
  if (expect.nearOwner) {
    const n = expect.nearOwner;
    if (typeof n.range !== 'number' || !(n.range > 0)) throw new Error(`nearOwner.range must be a positive number, got ${JSON.stringify(n.range)}`);
    if (n.minFraction !== undefined && !(typeof n.minFraction === 'number' && n.minFraction >= 0 && n.minFraction <= 1)) throw new Error('nearOwner.minFraction must be between 0 and 1');
    if (n.lastSeconds !== undefined && !(typeof n.lastSeconds === 'number' && n.lastSeconds > 0)) throw new Error('nearOwner.lastSeconds must be a positive number');
  }
  if (expect.ownerDamageTakenMax !== undefined && !(typeof expect.ownerDamageTakenMax === 'number' && expect.ownerDamageTakenMax >= 0)) {
    throw new Error(`ownerDamageTakenMax must be a number of hit points >= 0, got ${JSON.stringify(expect.ownerDamageTakenMax)}`);
  }
  const isNum = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
  for (const b of expect.blocks ?? []) {
    if (![b.x, b.y, b.z].every(isNum) || typeof b.block !== 'string' || !b.block) throw new Error(`Invalid block expectation ${JSON.stringify(b)}`);
  }
  for (const r of expect.regions ?? []) {
    if (!Array.isArray(r.from) || !Array.isArray(r.to) || ![...r.from, ...r.to].every(isNum) || typeof r.block !== 'string') {
      throw new Error(`Invalid region expectation ${JSON.stringify(r)}`);
    }
    if (r.mode && r.mode !== 'all' && r.mode !== 'none') throw new Error(`Region mode must be "all" or "none", got "${r.mode}"`);
  }
  for (const c of expect.containers ?? []) {
    if (![c.x, c.y, c.z].every(isNum) || !c.items || typeof c.items !== 'object') throw new Error(`Invalid container expectation ${JSON.stringify(c)}`);
    for (const v of Object.values(c.items)) parseComparison(v);
  }
  const checkDim = (d: unknown, what: unknown) => {
    if (d !== undefined && !(typeof d === 'string' && /^[a-z0-9_.-]+(:[a-z0-9_./-]+)?$/.test(d))) throw new Error(`Invalid dimension in ${JSON.stringify(what)}`);
  };
  for (const x of [...(expect.blocks ?? []), ...(expect.regions ?? []), ...(expect.containers ?? []), ...(expect.entities ?? [])]) checkDim((x as any).dimension, x);
  const checkMatch = (m: DataMatch) => {
    if (typeof m.path !== 'string' || !m.path.trim()) throw new Error(`Data check needs a path: ${JSON.stringify(m)}`);
    const given = ['equals', 'compare', 'exists'].filter((k) => (m as any)[k] !== undefined);
    if (given.length > 1) throw new Error(`Data check takes one of equals, compare or exists: ${JSON.stringify(m)}`);
    if (m.compare !== undefined) parseComparison(m.compare);
    if (m.exists !== undefined && typeof m.exists !== 'boolean') throw new Error(`Data check "exists" must be true or false: ${JSON.stringify(m)}`);
  };
  const checkBlockData = (b: BlockDataCheck) => {
    if (![b.x, b.y, b.z].every(isNum)) throw new Error(`Invalid blockData position ${JSON.stringify(b)}`);
    checkMatch(b);
    checkDim(b.dimension, b);
  };
  for (const b of expect.blockData ?? []) checkBlockData(b);
  for (const e of expect.entityData ?? []) {
    const byType = typeof e.type === 'string' && e.near && [e.near.x, e.near.y, e.near.z, e.near.radius].every(isNum);
    if (!(typeof e.selector === 'string' && e.selector.trim()) && !byType) throw new Error(`entityData needs a selector, or a type with near {x, y, z, radius}: ${JSON.stringify(e)}`);
    checkMatch(e);
    checkDim(e.dimension, e);
  }
  if (expect.nearBlocks) {
    const n = expect.nearBlocks;
    if (typeof n.block !== 'string' || !/^#?[a-z0-9_:/.-]+$/.test(n.block) || !(Number.isInteger(n.radius) && n.radius >= 1 && n.radius <= 4) || (n.min !== undefined && !(Number.isInteger(n.min) && n.min >= 1))) throw new Error(`Invalid nearBlocks ${JSON.stringify(n)} (radius 1 to 4)`);
  }
  if (expect.nearStructure) {
    const n = expect.nearStructure;
    if (typeof n.structure !== 'string' || !/^#?[a-z0-9_:/.-]+$/.test(n.structure) || !(typeof n.range === 'number' && n.range > 0)) throw new Error(`Invalid nearStructure ${JSON.stringify(n)}`);
  }
  for (const h of expect.harnessChecks ?? []) {
    if (!(typeof h.afterSec === 'number' && h.afterSec >= 0)) throw new Error(`harnessChecks afterSec must be seconds >= 0: ${JSON.stringify(h)}`);
    if (!(h.blocks?.length || h.blockData?.length)) throw new Error(`A harness check needs blocks or blockData: ${JSON.stringify(h)}`);
    validateExpectations({ blocks: h.blocks });
    for (const b of h.blockData ?? []) checkBlockData(b);
  }
}

/** True when the value found at a data path satisfies the check. */
export function dataMatches(value: SnbtValue | null | undefined, m: Pick<DataMatch, 'equals' | 'compare' | 'exists'>): boolean {
  const present = value !== null && value !== undefined;
  if (m.exists !== undefined) return present === m.exists;
  if (m.compare !== undefined) return present && typeof value === 'number' && compare(value, parseComparison(m.compare));
  if (m.equals !== undefined) {
    if (!present) return false;
    if (typeof m.equals === 'string' && typeof value === 'string') return value === m.equals || shortId(value) === shortId(m.equals);
    return String(value) === String(m.equals);
  }
  return present;
}

function describeMatch(m: Pick<DataMatch, 'equals' | 'compare' | 'exists'>): string {
  if (m.exists !== undefined) return m.exists ? 'present' : 'absent';
  if (m.compare !== undefined) return m.compare;
  if (m.equals !== undefined) return `== ${String(m.equals)}`;
  return 'present';
}

const where = (d?: string) => (d ? ` in ${d.replace(/^minecraft:/, '')}` : '');

export function hasWorldExpectations(expect: TaskExpectations | undefined): boolean {
  return Boolean(
    expect &&
      ((expect.blocks ?? []).length || (expect.regions ?? []).length || (expect.containers ?? []).length || (expect.entities ?? []).length || (expect.blockData ?? []).length || (expect.entityData ?? []).length)
  );
}

export function hasExpectations(expect: TaskExpectations | undefined): boolean {
  if (!expect) return false;
  return Boolean(
    Object.keys(expect.inventory ?? {}).length ||
      (expect.advancements ?? []).length ||
      Object.keys(expect.stats ?? {}).length ||
      expect.dimension ||
      expect.near ||
      Object.keys(expect.ownerInventory ?? {}).length ||
      expect.nearOwner ||
      Object.keys(expect.equipment ?? {}).length ||
      expect.ownerDamageTakenMax !== undefined ||
      expect.daytime !== undefined ||
      expect.food !== undefined ||
      expect.nearStructure !== undefined ||
      expect.nearBlocks !== undefined ||
      hasWorldExpectations(expect)
  );
}

export function evaluateExpectations(expect: TaskExpectations, evidence: Evidence, sources: { stats: string; advancements: string }): CheckResult[] {
  const results: CheckResult[] = [];
  for (const [item, expr] of Object.entries(expect.inventory ?? {})) {
    const id = shortId(item);
    const actual = evidence.items[id] ?? 0;
    results.push({ check: `inventory ${id}`, expected: expr, actual: String(actual), ok: compare(actual, parseComparison(expr)), source: 'RCON data get entity' });
  }
  for (const adv of expect.advancements ?? []) {
    const id = shortId(adv);
    const already = evidence.advancementsAtStart?.has(id) === true;
    const ok = !already && evidence.advancements.has(id);
    results.push({ check: `advancement ${id}`, expected: 'earned during the run', actual: already ? 'already had at start' : ok ? 'done' : 'not done', ok, source: sources.advancements });
  }
  for (const [key, expr] of Object.entries(expect.stats ?? {})) {
    const actual = evidence.statDeltas[key] ?? 0;
    results.push({ check: `stat ${key} (increase)`, expected: expr, actual: String(actual), ok: compare(actual, parseComparison(expr)), source: sources.stats });
  }
  if (expect.dimension) {
    const want = expect.dimension.includes(':') ? expect.dimension : `minecraft:${expect.dimension}`;
    results.push({ check: 'dimension', expected: want, actual: evidence.dimension ?? 'unknown', ok: evidence.dimension === want, source: 'RCON data get entity' });
  }
  const world = evidence.world;
  (expect.blocks ?? []).forEach((b, i) => {
    const ok = world?.blocks[i];
    results.push({
      check: `block ${b.block} at ${b.x} ${b.y} ${b.z}${where(b.dimension)}`,
      expected: 'present',
      actual: ok === undefined ? 'not checked' : ok ? 'present' : 'absent',
      ok: ok === true,
      source: 'RCON execute if block',
    });
  });
  (expect.regions ?? []).forEach((r, i) => {
    const res = world?.regions[i];
    const mode = r.mode ?? 'all';
    const ok = res !== undefined && (mode === 'all' ? res.matching === res.volume : res.matching === 0);
    results.push({
      check: `region ${r.from.join(' ')} to ${r.to.join(' ')}${where(r.dimension)}: ${mode === 'all' ? 'all' : 'no'} ${r.block}`,
      expected: mode === 'all' ? `${res?.volume ?? '?'} of ${res?.volume ?? '?'}` : `0 of ${res?.volume ?? '?'}`,
      actual: res === undefined ? 'not checked' : `${res.matching} of ${res.volume}`,
      ok,
      source: 'RCON execute if block',
    });
  });
  (expect.containers ?? []).forEach((c, i) => {
    const items = world?.containers[i];
    for (const [item, expr] of Object.entries(c.items)) {
      const id = shortId(item);
      const actual = items ? items[id] ?? 0 : null;
      results.push({
        check: `container at ${c.x} ${c.y} ${c.z}${where(c.dimension)}: ${id}`,
        expected: expr,
        actual: actual === null ? (items === undefined ? 'not checked' : 'no container') : String(actual),
        ok: actual !== null && compare(actual, parseComparison(expr)),
        source: 'RCON data get block',
      });
    }
  });
  (expect.entities ?? []).forEach((e, i) => {
    const actual = world?.entities?.[i];
    results.push({
      check: `entity ${shortId(e.type)} within ${e.radius} of ${e.x} ${e.y} ${e.z}${where(e.dimension)}`,
      expected: e.count,
      actual: actual === undefined ? 'not checked' : String(actual),
      ok: actual !== undefined && compare(actual, parseComparison(e.count)),
      source: 'RCON execute if entity',
    });
  });
  (expect.blockData ?? []).forEach((b, i) => {
    const v = world?.blockData?.[i];
    results.push({
      check: `block data ${b.path} at ${b.x} ${b.y} ${b.z}${where(b.dimension)}`,
      expected: describeMatch(b),
      actual: v === undefined ? 'not checked' : v === null ? 'absent' : JSON.stringify(v),
      ok: v !== undefined && dataMatches(v, b),
      source: 'RCON data get block',
    });
  });
  (expect.entityData ?? []).forEach((e, i) => {
    const v = world?.entityData?.[i];
    results.push({
      check: `entity data ${e.path} on ${e.selector ?? `nearest ${e.type}`}${where(e.dimension)}`,
      expected: describeMatch(e),
      actual: v === undefined ? 'not checked' : v === null ? 'absent' : JSON.stringify(v),
      ok: v !== undefined && dataMatches(v, e),
      source: 'RCON data get entity',
    });
  });
  if (expect.nearStructure) {
    const n = expect.nearStructure;
    const d = evidence.structureDistance;
    results.push({
      check: `bot within ${n.range} of a ${n.structure}`,
      expected: `<=${n.range}`,
      actual: d === undefined ? 'not checked' : d === null ? 'none found nearby' : `${d} blocks`,
      ok: typeof d === 'number' && d <= n.range,
      source: 'RCON locate structure (read-only)',
    });
  }
  if (expect.nearBlocks) {
    const n = expect.nearBlocks;
    const c = evidence.nearBlocksCount;
    results.push({
      check: `${n.min ?? 1}+ ${n.block} within ${n.radius} blocks of the bot`,
      expected: `>=${n.min ?? 1}`,
      actual: c === undefined ? 'not checked' : String(c),
      ok: typeof c === 'number' && c >= (n.min ?? 1),
      source: 'RCON execute if block (read-only)',
    });
  }
  if (expect.near) {
    const n = expect.near;
    const p = evidence.pos;
    const d = p ? Math.hypot(p[0] - (n.x + 0.5), p[1] - n.y, p[2] - (n.z + 0.5)) : null;
    results.push({
      check: `bot within ${n.range} of ${n.x} ${n.y} ${n.z}`,
      expected: `<=${n.range}`,
      actual: d === null ? 'unknown' : d.toFixed(1),
      ok: d !== null && d <= n.range,
      source: 'RCON data get entity Pos',
    });
  }
  for (const [item, expr] of Object.entries(expect.ownerInventory ?? {})) {
    const id = shortId(item);
    const known = evidence.ownerItems !== undefined;
    const actual = evidence.ownerItems?.[id] ?? 0;
    results.push({ check: `owner inventory ${id}`, expected: expr, actual: known ? String(actual) : 'unknown', ok: known && compare(actual, parseComparison(expr)), source: 'RCON data get entity (owner)' });
  }
  if (expect.nearOwner) {
    const n = expect.nearOwner;
    const minFraction = n.minFraction ?? 0.8;
    let samples = evidence.ownerDistances ?? [];
    if (n.lastSeconds !== undefined && samples.length) {
      const tEnd = samples[samples.length - 1].t;
      samples = samples.filter((s) => s.t >= tEnd - n.lastSeconds! * 1000);
    }
    const within = samples.filter((s) => s.d !== null && s.d <= n.range).length;
    const fraction = samples.length ? within / samples.length : 0;
    const worst = samples.reduce((m, s) => (s.d === null ? m : Math.max(m, s.d)), 0);
    results.push({
      check: `bot within ${n.range} of the owner${n.lastSeconds !== undefined ? ` (last ${n.lastSeconds} s)` : ''}`,
      expected: `>=${Math.round(minFraction * 100)}% of polls`,
      actual: samples.length ? `${Math.round(fraction * 100)}% of ${samples.length} polls (farthest ${worst.toFixed(1)})` : 'no polls',
      ok: samples.length > 0 && fraction >= minFraction,
      source: 'RCON data get entity Pos, both players, every poll',
    });
  }
  if (expect.ownerDamageTakenMax !== undefined) {
    const known = evidence.ownerDamageTaken !== undefined;
    results.push({
      check: 'owner damage taken (hit points)',
      expected: `<=${expect.ownerDamageTakenMax}`,
      actual: known ? String(evidence.ownerDamageTaken) : 'unknown',
      ok: known && evidence.ownerDamageTaken! <= expect.ownerDamageTakenMax,
      source: 'owner damage_taken stat / 10',
    });
  }
  if (expect.daytime !== undefined) {
    const known = evidence.daytime !== undefined;
    results.push({ check: 'world daytime (ticks)', expected: expect.daytime, actual: known ? String(evidence.daytime) : 'unknown', ok: known && compare(evidence.daytime!, parseComparison(expect.daytime)), source: 'RCON time query daytime' });
  }
  if (expect.food !== undefined) {
    const known = evidence.food !== undefined;
    results.push({ check: 'bot food level', expected: expect.food, actual: known ? String(evidence.food) : 'unknown', ok: known && compare(evidence.food!, parseComparison(expect.food)), source: 'RCON data get entity foodLevel' });
  }
  for (const [slot, want] of Object.entries(expect.equipment ?? {})) {
    const wanted = shortId(want as string);
    const known = evidence.equipment !== undefined;
    const actual = known ? evidence.equipment![slot] ?? 'none' : 'unknown';
    results.push({ check: `equipment ${slot}`, expected: wanted, actual, ok: known && actual === wanted, source: 'RCON data get entity equipment' });
  }
  if (expect.maxDeaths !== undefined) {
    results.push({ check: 'deaths', expected: `<=${expect.maxDeaths}`, actual: String(evidence.deaths), ok: evidence.deaths <= expect.maxDeaths, source: 'bot_oracle death events' });
  }
  return results;
}
