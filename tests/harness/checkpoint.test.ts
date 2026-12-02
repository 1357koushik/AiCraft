import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { manifestFromRun, preparedManifest, refuseToSave, resolveCheckpoint, validateManifest, writeCheckpoint } from '../../src/harness/checkpoint.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const verdict = (status: string, assists: string[] = []): any => ({
  status,
  reason: '',
  checks: [],
  assists,
  deaths: 0,
  deathMessages: [],
  discrepancies: [],
  startedAt: '',
  endedAt: '',
  durationSec: 1,
  finalSnapshot: { name: 'dragonai', online: true, items: { ender_eye: 2 }, dimension: 'minecraft:the_end', pos: [100, 49, 0] },
});

/** A fake world folder, as a stopped server leaves it. */
function fakeWorld(root: string): string {
  const w = path.join(root, 'run_world');
  fs.mkdirSync(path.join(w, 'region'), { recursive: true });
  fs.writeFileSync(path.join(w, 'level.dat'), 'x');
  fs.writeFileSync(path.join(w, 'session.lock'), 'lock');
  return w;
}

describe('checkpoints', () => {
  it('manifest validation', () => {
    expect(validateManifest(manifestFromRun('end_arrival', '7', 'plan_1', verdict('PASS')))).toEqual([]);
    expect(validateManifest(preparedManifest('arena', '7', 'scenarios/plans/x.json'))).toEqual([]);
    expect(validateManifest({ name: 'a', seed: '7', kind: 'saved', createdAt: 'yesterday' })).toEqual(expect.arrayContaining(['createdAt missing or not a date']));
    expect(validateManifest({ ...manifestFromRun('a', '7', 'r', verdict('PASS')), verdict: 'FAIL' })).toEqual(['a saved checkpoint needs sourceRunId and verdict PASS']);
    expect(validateManifest(null)).toEqual(['manifest is not an object']);
  });

  it('FAIL or assisted refused', () => {
    expect(refuseToSave(verdict('PASS'))).toBeNull();
    expect(refuseToSave(verdict('FAIL'))).toMatch(/FAIL/);
    expect(refuseToSave(verdict('PASS', ['give dragonai diamond 1']))).toMatch(/1 assist/);
    const root = tmp();
    // Even when asked directly, a manifest that does not say PASS is not written.
    expect(() => writeCheckpoint({ root, worldDir: fakeWorld(root), manifest: { ...manifestFromRun('a', '7', 'r', verdict('PASS')), verdict: 'FAIL' } })).toThrow(/Not saving/);
  });

  it("'{seed}' resolution", () => {
    const root = tmp();
    const world = fakeWorld(root);
    fs.writeFileSync(path.join(root, 'places.json'), '{"version":1}');
    const dir = writeCheckpoint({ root, worldDir: world, placesFile: path.join(root, 'places.json'), manifest: manifestFromRun('end_arrival', '42', 'plan_9', verdict('PASS')) });
    expect(fs.existsSync(path.join(dir, 'world', 'level.dat'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'world', 'session.lock'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'places.json'))).toBe(true);
    const r = resolveCheckpoint('end_arrival/{seed}', '42', root);
    expect(r.worldDir).toBe(path.join(root, 'end_arrival', '42', 'world'));
    expect(r.manifest).toMatchObject({ kind: 'saved', sourceRunId: 'plan_9', dimension: 'minecraft:the_end' });
    expect(() => resolveCheckpoint('end_arrival/{seed}', '7', root)).toThrow(/no manifest/);
    expect(() => resolveCheckpoint('end_arrival/{seed}', undefined, root)).toThrow(/needs a seed/);
  });

  it('recipe manifest marked prepared', () => {
    const root = tmp();
    writeCheckpoint({ root, worldDir: fakeWorld(root), manifest: preparedManifest('blaze_arena', '7', 'scenarios/plans/blaze_arena.json') });
    const r = resolveCheckpoint('blaze_arena/{seed}', '7', root);
    expect(r.manifest).toMatchObject({ kind: 'prepared', recipe: 'scenarios/plans/blaze_arena.json' });
    expect(r.manifest.sourceRunId).toBeUndefined();
  });
});
