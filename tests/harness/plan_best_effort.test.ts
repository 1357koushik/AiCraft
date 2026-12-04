import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { runPlan } from '../../src/skills/contract.js';

describe('best-effort plan steps', () => {
  it('goes on past a best-effort step that fails, and stops at an ordinary one', async () => {
    const ran: string[] = [];
    const mk = (name: string, status: 'done' | 'failed') => ({
      name,
      summary: name,
      args: z.object({}).passthrough(),
      check: () => ({ ok: true as const }),
      run: async () => {
        ran.push(name);
        return status === 'done' ? { status: 'done' as const, message: 'ok', evidence: [] } : { status: 'failed' as const, cause: 'not_found_nearby' as const, message: 'none', evidence: [] };
      },
    });
    const registry = new Map<string, any>([['food', mk('food', 'failed')], ['hunt', mk('hunt', 'done')], ['bad', mk('bad', 'failed')]]);
    const bot: any = { inventory: { items: () => [], slots: [] }, entity: { position: { distanceTo: () => 0, clone() { return this; } } } };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    const r1 = await runPlan({ steps: [{ skill: 'food', args: {}, bestEffort: true }, { skill: 'hunt', args: {} }] }, registry, ctx);
    expect(r1.outcome).toBe('completed');
    expect(ran).toEqual(['food', 'hunt']);
    const r2 = await runPlan({ steps: [{ skill: 'bad', args: {} }, { skill: 'hunt', args: {} }] }, registry, ctx);
    expect(r2.outcome).toBe('stopped');
  });
});
