import { describe, it, expect } from 'vitest';
import { formatRecords, parseRunId, summarizeRecords } from '../../src/harness/records.js';

describe('lifetime records', () => {
  it('reads scenario and kind from a run folder name', () => {
    expect(parseRunId('plan_20261202_204828_phase8_end_walk-2')).toEqual({ kind: 'plan', scenario: 'phase8_end_walk' });
    expect(parseRunId('brain_20261202_185332_companion_chat_queue_restart')).toEqual({ kind: 'brain', scenario: 'chat_queue_restart' });
    expect(parseRunId('matrix_20261202_194448_full')).toBeNull();
  });

  it('counts every run per seed, not the last batch', () => {
    const r = (seed: string, status: string, i: number) => ({ scenario: 'guard_night', kind: 'brain', seed, status, runId: `brain_2026120${i}_000000_guard_night` });
    const rows = summarizeRecords([r('7', 'FAIL', 1), r('7', 'PASS', 2), r('42', 'PASS', 3), r('42', 'PASS', 4)]);
    expect(rows).toEqual([{ scenario: 'guard_night', runs: 4, pass: 3, bySeed: { '42': '2/2', '7': '1/2' }, recent: 'FPPP' }]);
    expect(formatRecords(rows)).toMatch(/\| guard_night \| 3\/4 \| - \| 1\/2 \| 2\/2 \| FPPP \|/);
  });
});
