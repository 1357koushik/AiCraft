import { describe, it, expect } from 'vitest';
import path from 'path';
import { analyse, analyseRun, parseLog, parseTimeline, waveTimes } from '../../scripts/owner_damage_timeline';

const fixture = (name: string) => path.join(__dirname, '..', 'fixtures', name);

describe('owner damage timeline', () => {
  it('finds the wave-2 hit in the guard_night run after the guard changes', () => {
    // Trimmed from logs/runs/brain_20261129_012302_guard_night (seed 7): the bot killed the skeleton while a zombie reached the owner.
    const a = analyseRun(fixture('guard_night_after'));
    expect(a.wavesHit).toEqual([1, 2]);
    expect(a.drops.map((d) => Math.round(d.t))).toEqual([18, 58]);
    expect(a.drops[1].lines.some((l) => l.includes('killed skeleton'))).toBe(true);
  });

  it('finds only wave-1 hits in the run before them', () => {
    // Trimmed from logs/runs/brain_20261128_161152_guard_night (seed 7, PASS with 5 hp owner damage).
    const a = analyseRun(fixture('guard_night_before'));
    expect(a.wavesHit).toEqual([1]);
    expect(a.drops.every((d) => d.t < 25)).toBe(true);
  });

  it('works out waves, drops and distances from plain records', () => {
    expect(waveTimes([{ at: 50 }, { at: 10 }, { at: 10 }])).toEqual([10, 50]);
    const { t0, snapshots } = parseTimeline(
      [
        '{"at":"2026-01-01T00:00:00.000Z","kind":"mark","label":"t0"}',
        '{"at":"2026-01-01T00:00:01.000Z","kind":"snapshot","player":{"name":"O","online":true,"pos":[0,0,0],"health":20}}',
        '{"at":"2026-01-01T00:00:01.500Z","kind":"snapshot","player":{"name":"B","online":true,"pos":[3,0,4],"health":20}}',
        '{"at":"2026-01-01T00:00:12.000Z","kind":"snapshot","player":{"name":"O","online":true,"pos":[0,0,0],"health":17}}',
        'not json',
      ].join('\n'),
    );
    const log = parseLog('2026-01-01T00:00:11.000Z [reflex] fight: took over\n2026-01-01T00:00:02.000Z [plan] step', t0);
    const a = analyse({ snapshots, log, waves: [10], owner: 'O', bot: 'B' });
    expect(a.drops).toHaveLength(1);
    expect(a.drops[0]).toMatchObject({ from: 20, to: 17, wave: 1, waveAt: 10, distance: 5 });
    expect(a.drops[0].lines).toEqual(['11.0s [reflex] fight: took over']);
    expect(a.totalLost).toBe(3);
    expect(a.maxBotDistance).toBe(5);
  });
});
