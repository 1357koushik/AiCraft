import { describe, expect, it } from 'vitest';
import { resolveParallelism, runWorkerPool } from '../../src/harness/worker_pool.js';

describe('resolveParallelism', () => {
  it('stays sequential when omitted and scales dynamically with memory when auto', () => {
    expect(resolveParallelism(undefined, 6, 32768, 1800, 1024)).toBe(1);
    expect(resolveParallelism('auto', 6, 16384, 1800, 1024)).toBe(6);
    expect(resolveParallelism('auto', 12, 16384, 1800, 1024)).toBe(8);
    expect(resolveParallelism(2, 6, 32768, 1800, 1024)).toBe(2);
    expect(resolveParallelism(10, 3, 32768, 1800, 1024)).toBe(3);
  });
});

describe('runWorkerPool', () => {
  it('caps in-flight concurrency and stops dispatching remaining items on --bail failure', async () => {
    let active = 0;
    let peak = 0;
    const seen: string[] = [];
    const items = ['a', 'b', 'c', 'd', 'e', 'f'];

    const out = await runWorkerPool(
      items,
      2,
      {
        bail: true,
        isPass: (r) => r.ok,
      },
      async (item) => {
        active++;
        peak = Math.max(peak, active);
        seen.push(item);
        await new Promise((r) => setTimeout(r, item === 'b' ? 5 : 25));
        active--;
        return { item, ok: item !== 'b' };
      },
    );

    expect(peak).toBeLessThanOrEqual(2);
    expect(out.stoppedEarly).toBe(true);
    expect(seen.length).toBeLessThan(items.length);
    expect(out.skipped).toBeGreaterThan(0);
  });
});
