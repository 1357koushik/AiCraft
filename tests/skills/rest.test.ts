import { describe, it, expect } from 'vitest';
import { restSkill } from '../../src/skills/rest.js';

const ctxFor = (bot: any, aborted = false) => ({ bot, signal: { aborted } as any, log: () => undefined }) as any;

describe('rest', () => {
  it('is done at once when health is already there', async () => {
    const r = await restSkill.run(ctxFor({ health: 19, food: 20 }), { health: 18 });
    expect(r.status).toBe('done');
  });

  it('stops when cancelled', async () => {
    const r = await restSkill.run(ctxFor({ health: 5, food: 20 }, true), { health: 18, maxSec: 5 });
    expect(r.status).toBe('interrupted');
  });
});
