import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { countEntities, locateStructure, parseLocateReply, readBlockData, readEntityData, testBlock } from '../../src/oracle/probe.js';
import { dataMatches, evaluateExpectations, validateExpectations, Evidence, TaskExpectations } from '../../src/oracle/expect.js';
import { OracleSession, entitySelector } from '../../src/oracle/session.js';

/** An RCON stand-in: answers each command from the first matching rule, and remembers what it was sent. */
function fakeRcon(rules: Array<[RegExp, string]>) {
  const sent: string[] = [];
  return {
    sent,
    async command(cmd: string) {
      sent.push(cmd);
      for (const [re, reply] of rules) if (re.test(cmd)) return reply;
      return '';
    },
    close() {},
  } as any;
}

const baseEvidence = (over: Partial<Evidence> = {}): Evidence => ({ items: {}, advancements: new Set(), statDeltas: {}, deaths: 0, ...over });
const sources = { stats: 's', advancements: 'a' };

describe('judge: advancement baseline', () => {
  it('an advancement the bot already had at t0 does not count', () => {
    const want: TaskExpectations = { advancements: ['end/kill_dragon'] };
    const had = evaluateExpectations(want, baseEvidence({ advancements: new Set(['end/kill_dragon']), advancementsAtStart: new Set(['end/kill_dragon']) }), sources);
    expect(had[0]).toMatchObject({ ok: false, actual: 'already had at start' });
    const earned = evaluateExpectations(want, baseEvidence({ advancements: new Set(['end/kill_dragon']), advancementsAtStart: new Set() }), sources);
    expect(earned[0].ok).toBe(true);
  });
});

describe('judge: dimensions', () => {
  it('scopes entity, block and container checks with execute in', async () => {
    const rcon = fakeRcon([[/if entity/, 'Test passed, count: 1'], [/if block/, 'Test passed'], [/data get block/, '0, 64, 0 has the following block data: []']]);
    expect(await countEntities(rcon, 'end_crystal', 0, 80, 0, 110, 'the_end')).toBe(1);
    expect(await testBlock(rcon, 0, 64, 0, 'bedrock', 'the_end')).toBe(true);
    await readBlockData(rcon, 0, 64, 0, 'Items', 'minecraft:the_nether');
    expect(rcon.sent[0]).toBe('execute in minecraft:the_end if entity @e[type=minecraft:end_crystal,x=0,y=80,z=0,distance=..110]');
    expect(rcon.sent[1]).toBe('execute in minecraft:the_end if block 0 64 0 minecraft:bedrock');
    expect(rcon.sent[2]).toBe('execute in minecraft:the_nether run data get block 0 64 0 Items');
  });

  it('without a dimension the commands are unchanged', async () => {
    const rcon = fakeRcon([[/if block/, 'Test failed']]);
    expect(await testBlock(rcon, 1, 2, 3, 'stone')).toBe(false);
    expect(rcon.sent[0]).toBe('execute if block 1 2 3 minecraft:stone');
  });
});

describe('judge: nearStructure', () => {
  it('reads the distance from the locate reply and compares it with the range', async () => {
    const rcon = fakeRcon([[/locate structure/, 'The nearest minecraft:village_plains is at [120, ~, -48] (131 blocks away)']]);
    expect(await locateStructure(rcon, '#village', [10.2, 70, 3.9])).toBe(131);
    expect(rcon.sent[0]).toBe('execute positioned 10.2 70.0 3.9 run locate structure #minecraft:village');
    const want: TaskExpectations = { nearStructure: { structure: '#village', range: 150 } };
    expect(evaluateExpectations(want, baseEvidence({ structureDistance: 131 }), sources)[0].ok).toBe(true);
    expect(evaluateExpectations({ nearStructure: { structure: '#village', range: 100 } }, baseEvidence({ structureDistance: 131 }), sources)[0].ok).toBe(false);
  });

  it('fails honestly when the server finds no structure', () => {
    expect(parseLocateReply('Could not find a structure of type "minecraft:stronghold" nearby')).toBeNull();
    const r = evaluateExpectations({ nearStructure: { structure: 'stronghold', range: 24 } }, baseEvidence({ structureDistance: null }), sources)[0];
    expect(r).toMatchObject({ ok: false, actual: 'none found nearby' });
    expect(() => parseLocateReply('Unknown command')).toThrow();
  });
});

describe('judge: block and entity data', () => {
  it('a beacon primary effect equals minecraft:speed', async () => {
    const rcon = fakeRcon([[/primary_effect/, '-17, 64, 22 has the following block data: "minecraft:speed"']]);
    const v = await readBlockData(rcon, -17, 64, 22, 'primary_effect');
    expect(v).toBe('minecraft:speed');
    expect(dataMatches(v, { equals: 'minecraft:speed' })).toBe(true);
    expect(dataMatches(v, { equals: 'speed' })).toBe(true);
    expect(dataMatches(v, { equals: 'minecraft:haste' })).toBe(false);
  });

  it('a lectern page compares as a number, and missing data is absent', async () => {
    const rcon = fakeRcon([[/Page/, '3, 64, 5 has the following block data: 2'], [/Book/, 'Found no elements matching Book']]);
    expect(dataMatches(await readBlockData(rcon, 3, 64, 5, 'Page'), { compare: '>=1' })).toBe(true);
    const book = await readBlockData(rcon, 3, 64, 5, 'Book');
    expect(book).toBeNull();
    expect(dataMatches(book, { exists: true })).toBe(false);
    expect(dataMatches(book, { exists: false })).toBe(true);
  });

  it('a leashed animal: the nearest of a type within a radius', async () => {
    const check = { type: 'cow', near: { x: 10, y: 64, z: 10, radius: 6 }, path: 'leash', exists: true };
    expect(entitySelector(check)).toBe('@e[type=minecraft:cow,x=10,y=64,z=10,distance=..6,sort=nearest,limit=1]');
    const rcon = fakeRcon([[/leash/, 'Cow has the following entity data: {UUID: [I; 1, 2, 3, 4]}']]);
    expect(dataMatches(await readEntityData(rcon, entitySelector(check), 'leash'), check)).toBe(true);
  });

  it('the bot riding something has a RootVehicle; a missing entity reads as absent', async () => {
    const rcon = fakeRcon([[/dragonai RootVehicle/, 'dragonai has the following entity data: {Attach: [I; 1, 2, 3, 4], Entity: {id: "minecraft:horse"}}'], [/nobody/, 'No entity was found']]);
    expect(dataMatches(await readEntityData(rcon, 'dragonai', 'RootVehicle'), { exists: true })).toBe(true);
    expect(await readEntityData(rcon, 'nobody', 'RootVehicle')).toBeNull();
  });
});

describe('judge: validation', () => {
  it('rejects malformed data checks, structures and harness checks', () => {
    expect(() => validateExpectations({ blockData: [{ x: 1, y: 2, z: 3, path: '' }] })).toThrow(/path/);
    expect(() => validateExpectations({ blockData: [{ x: 1, y: 2, z: 3, path: 'Page', equals: 1, compare: '>=1' }] })).toThrow(/one of/);
    expect(() => validateExpectations({ blockData: [{ x: 1, y: 2, z: 3, path: 'Page', compare: 'lots' }] })).toThrow();
    expect(() => validateExpectations({ entityData: [{ path: 'leash' } as any] })).toThrow(/selector/);
    expect(() => validateExpectations({ blocks: [{ x: 1, y: 2, z: 3, block: 'stone', dimension: 'The End!' }] })).toThrow(/dimension/);
    expect(() => validateExpectations({ nearStructure: { structure: 'village', range: 0 } })).toThrow();
    expect(() => validateExpectations({ harnessChecks: [{ afterSec: 5 }] })).toThrow(/blocks or blockData/);
    expect(() => validateExpectations({ blockData: [{ x: 1, y: 2, z: 3, path: 'Page', compare: '>=1' }], nearStructure: { structure: '#village', range: 200 }, harnessChecks: [{ afterSec: 5, blocks: [{ x: 1, y: 2, z: 3, block: 'air' }] }] })).not.toThrow();
  });
});

describe('judge: harness checks', () => {
  it('a failed setup check makes the run an ERROR with a harness fault, whatever the bot did', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-'));
    const logPath = path.join(dir, 'latest.log');
    // The datapack's t0 mark, so begin() opens the measured window.
    fs.writeFileSync(logPath, '[12:00:00] [Server thread/INFO]: [Server] [oracle] {"ev":"mark","label":"t0"}\n');
    const rcon = fakeRcon([
      [/if block 125 121 115 minecraft:air/, 'Test failed'],
      [/data get entity dragonai Inventory/, 'dragonai has the following entity data: [{count: 3, Slot: 0b, id: "minecraft:bread"}]'],
      [/data get entity dragonai/, 'Found no elements matching x'],
    ]);
    const s = new OracleSession({
      rcon,
      logPath,
      worldDir: dir,
      bot: 'dragonai',
      owners: [],
      expect: { inventory: { bread: '>=1' }, harnessChecks: [{ afterSec: 0, blocks: [{ x: 125, y: 121, z: 115, block: 'air' }] }] },
      timelinePath: path.join(dir, 'timeline.ndjson'),
    });
    await s.begin();
    await s.poll();
    const v = await s.finish('plan completed');
    expect(v.status).toBe('ERROR');
    expect(v.harnessFault).toMatch(/no air at 125 121 115/);
    expect(v.reason).toMatch(/^Harness check failed/);
  });
});
