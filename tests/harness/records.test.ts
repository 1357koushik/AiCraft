import { describe, it, expect } from 'vitest';
import { formatRecords, parseRunId, summarizeRecords, recordedStatus, unfinishedReason } from '../../src/harness/records.js';
import { failUnfinished } from '../../src/harness/judged_run.js';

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

describe('runs that did not finish', () => {
  it('counts a plan PASS whose plan stopped as a FAIL, and leaves finished runs and other verdicts alone', () => {
    expect(recordedStatus('PASS', { outcome: 'stopped' })).toBe('FAIL');
    expect(recordedStatus('PASS', { outcome: 'completed' })).toBe('PASS');
    expect(recordedStatus('PASS', null)).toBe('PASS');
    expect(recordedStatus('FAIL', { outcome: 'stopped' })).toBe('FAIL');
  });

  it('turns a PASS verdict into a FAIL when the run did not finish', () => {
    expect(failUnfinished({ status: 'PASS', reason: 'All expectations confirmed by the server.' }, 'plan stopped: Stopped at step 1 (go_to)')).toMatchObject({ status: 'FAIL' });
    expect(failUnfinished({ status: 'PASS', reason: 'ok' }, undefined).status).toBe('PASS');
    expect(failUnfinished({ status: 'ERROR', reason: 'x' }, 'plan stopped').status).toBe('ERROR');
  });
});

describe('plans meant to stop', () => {
  const stopped = (at: number, cause: string) => ({ outcome: 'stopped', message: 'Stopped', stoppedAt: at - 1, steps: Array.from({ length: at }, (_, i) => ({ result: { cause: i === at - 1 ? cause : undefined } })) });
  it('counts a negative test as finished only when it stops at the declared step with the declared cause', () => {
    const want = { atStep: 2, cause: 'missing_tool' };
    expect(unfinishedReason(stopped(2, 'missing_tool'), want)).toBeNull();
    expect(unfinishedReason(stopped(1, 'unreachable'), want)).toMatch(/stopped at step 1/);
    expect(unfinishedReason(stopped(2, 'unreachable'), want)).toMatch(/meant to stop/);
    expect(unfinishedReason({ outcome: 'completed', steps: [] }, want)).toMatch(/completed/);
    expect(recordedStatus('PASS', stopped(2, 'missing_tool'), want)).toBe('PASS');
    expect(unfinishedReason({ outcome: 'completed', steps: [] })).toBeNull();
  });
});
