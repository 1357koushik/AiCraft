import { describe, it, expect } from 'vitest';
import { isTransientLlmError, RETRY_WAITS_MS, withRetry } from '../../src/brain/llm_client.js';

const ok = { text: 'ok', inputTokens: 1, outputTokens: 1, latencyMs: 1 };

describe('LLM retries', () => {
  it('treats overload, rate limits and network errors as transient, and a bad key as final', () => {
    expect(isTransientLlmError('openai 503: [{ "message": "This model is currently experiencing high demand." }]')).toBe(true);
    expect(isTransientLlmError('openai 429: slow down')).toBe(true);
    expect(isTransientLlmError('fetch failed')).toBe(true);
    // The status regex once held a stray backspace, so no status was ever read and a bad key was retried too.
    expect(isTransientLlmError('openai 401: invalid api key')).toBe(false);
    expect(isTransientLlmError('Anthropic 400: bad request')).toBe(false);
  });

  it('waits out an overload of about a minute', async () => {
    let calls = 0;
    const waited: number[] = [];
    const r = await withRetry(
      async () => {
        if (++calls < 5) throw new Error('openai 503: high demand');
        return ok;
      },
      RETRY_WAITS_MS,
      async (ms) => void waited.push(ms),
    );
    expect(r).toBe(ok);
    expect(waited).toEqual([1000, 3000, 9000, 20000]);
    expect(RETRY_WAITS_MS.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60000);
  });

  it('gives up at once on a client error, and after the last wait on a long outage', async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw new Error('openai 401: invalid api key'); }, RETRY_WAITS_MS, async () => undefined)).rejects.toThrow(/401/);
    expect(calls).toBe(1);
    calls = 0;
    await expect(withRetry(async () => { calls++; throw new Error('openai 503: down'); }, [5, 5], async () => undefined)).rejects.toThrow(/503/);
    expect(calls).toBe(3);
  });
});

describe('done means the whole job', () => {
  it('refuses done while the task\'s raw material is still in hand', async () => {
    const { unfinishedInputs } = await import('../../src/brain/loop.js');
    const task = 'smelt the raw iron that is in the chest at 102 121 100 into iron ingots';
    // smelt_from_chest: done_when iron_ingot >= 1, 1 of 3 smelted, 2 raw_iron still held.
    expect(unfinishedInputs(task, { inventory: { iron_ingot: '>=1' } } as any, { raw_iron: 2, iron_ingot: 1 })).toMatch(/2 raw_iron is still in hand/);
    expect(unfinishedInputs(task, { inventory: { iron_ingot: '>=3' } } as any, { iron_ingot: 3 })).toBeNull();
    // Raw iron the task never mentioned is not the job's business.
    expect(unfinishedInputs('get me 2 iron ingots', { inventory: { iron_ingot: '>=2' } } as any, { raw_iron: 5, iron_ingot: 2 })).toBeNull();
  });
});
