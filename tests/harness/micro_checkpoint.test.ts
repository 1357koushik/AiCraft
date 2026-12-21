import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectMicroMilestones,
  listMicroCheckpoints,
  MicroCheckpointRecorder,
  saveLiveMicroCheckpoint,
} from '../../src/harness/micro_checkpoint.js';
import { resolveCheckpoint, validateManifest } from '../../src/harness/checkpoint.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-micro-cp-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('mid-stage micro-checkpoints', () => {
  it('detects all five intermediate milestones cleanly without duplicates', () => {
    const due = detectMicroMilestones({
      snapshot: {
        name: 'dragonai',
        online: true,
        dimension: 'minecraft:the_nether',
        items: { blaze_rod: 8 },
        pos: [10, 64, 10],
      },
      logLines: [
        '[plan] step 12 -> done: Found nether_fortress at 20 64 -30',
        '[obtain] fell back 20 blocks from the spawner to heal: done',
        '[explore_for] Found warped_forest at 90 70 40',
      ],
      alreadySaved: new Set(['nether_entered']),
    });
    expect(due).toEqual(['rods_collected', 'fortress_found', 'spawner_reached', 'enderman_biome_found']);
  });

  it('saves under micro/ isolated from main acceptance checkpoints and resolves via micro:<name>/{seed}', async () => {
    const root = makeTmpDir();
    const worldDir = makeTmpDir();
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'dummy-world');
    fs.writeFileSync(path.join(worldDir, 'session.lock'), 'locked');
    const cmds: string[] = [];

    const savedDir = await saveLiveMicroCheckpoint({
      rcon: { command: async (c: string) => { cmds.push(c); return 'ok'; } },
      worldDir,
      milestone: 'fortress_found',
      seed: '7',
      sourceRunId: 'plan_test_1',
      snapshot: { name: 'dragonai', online: true, dimension: 'minecraft:the_nether', items: {}, pos: [5, 70, 5] },
      root,
    });

    expect(cmds).toEqual(['save-off', 'save-all flush', 'save-on']);
    expect(savedDir).toContain(path.join('micro', 'fortress_found', '7'));
    expect(fs.existsSync(path.join(savedDir, 'world', 'session.lock'))).toBe(false);

    const resolved = resolveCheckpoint('micro:fortress_found/{seed}', '7', root);
    expect(resolved.manifest.kind).toBe('micro');
    expect(resolved.manifest.milestone).toBe('fortress_found');
    expect(resolved.manifest.sourceRunId).toBe('plan_test_1');
    expect(listMicroCheckpoints(root).length).toBe(1);

    // Main acceptance checkpoint validation stays strict.
    expect(validateManifest({ name: 'stage_fortress', seed: '7', kind: 'saved', createdAt: new Date().toISOString(), sourceRunId: 'r1', verdict: 'FAIL' }).length).toBeGreaterThan(0);
    expect(validateManifest({ name: 'fortress_found', seed: '7', kind: 'micro', createdAt: new Date().toISOString(), sourceRunId: 'r1' }).length).toBeGreaterThan(0);
  });

  it('re-enables world saving even if copy fails and saves each milestone only once', async () => {
    const root = makeTmpDir();
    const worldDir = makeTmpDir();
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'dummy-world');
    const cmds: string[] = [];
    const logs: string[] = [];

    const recorder = new MicroCheckpointRecorder({
      seed: '42',
      runId: 'plan_test_2',
      worldDir,
      rcon: { command: async (c: string) => { cmds.push(c); return 'ok'; } },
      log: (l) => logs.push(l),
      root,
    });

    const first = await recorder.check({ name: 'dragonai', online: true, dimension: 'minecraft:the_nether', items: {} });
    const second = await recorder.check({ name: 'dragonai', online: true, dimension: 'minecraft:the_nether', items: {} });
    expect(first).toEqual(['nether_entered']);
    expect(second).toEqual([]);
    expect(logs.some((l) => l.includes('[micro-checkpoint] saved nether_entered'))).toBe(true);

    // Ensure save-on runs in finally even when worldDir doesn't exist.
    const errCmds: string[] = [];
    await expect(
      saveLiveMicroCheckpoint({
        rcon: { command: async (c: string) => { errCmds.push(c); return 'ok'; } },
        worldDir: path.join(root, 'does_not_exist'),
        milestone: 'spawner_reached',
        seed: '42',
        sourceRunId: 'plan_test_2',
        snapshot: null,
        root,
      }),
    ).rejects.toThrow();
    expect(errCmds).toEqual(['save-off', 'save-all flush', 'save-on']);

    // Ensure a failed milestone is not retried on every subsequent poll tick.
    const retryCmds: string[] = [];
    const retryRecorder = new MicroCheckpointRecorder({
      seed: '42',
      runId: 'plan_test_3',
      worldDir: path.join(root, 'missing_world'),
      rcon: { command: async (c: string) => { retryCmds.push(c); return 'ok'; } },
      log: () => undefined,
      root,
    });
    await retryRecorder.check({ name: 'dragonai', online: true, dimension: 'minecraft:the_nether', items: {} });
    await retryRecorder.check({ name: 'dragonai', online: true, dimension: 'minecraft:the_nether', items: {} });
    expect(retryCmds.length).toBe(3); // only one save-off/save-all flush/save-on attempt
  });
});
