import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { canJumpCrit, hasBowAndArrows, hasLineOfSightAt } from '../../src/reflexes/combat.js';
import { creeperBackStep, threatsNear } from '../../src/skills/guard.js';

describe('line-of-sight sense', () => {
  const world = (solidAt: (p: Vec3) => boolean) => (p: Vec3) => {
    const s = solidAt(p);
    return { name: s ? 'stone' : 'air', boundingBox: s ? 'block' : 'empty' };
  };

  it('sees through air and short grass, but not through a stone wall', () => {
    const open = world(() => false);
    expect(hasLineOfSightAt(open, new Vec3(0.5, 65.6, 0.5), new Vec3(8.5, 65.3, 0.5))).toBe(true);

    const walled = world((p) => Math.floor(p.x) === 4);
    expect(hasLineOfSightAt(walled, new Vec3(0.5, 65.6, 0.5), new Vec3(8.5, 65.3, 0.5))).toBe(false);
  });

  it('prefers clear-LOS threats over closer mobs behind a wall', () => {
    const bot: any = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p: Vec3) => ({ name: Math.floor(p.x) === 2 ? 'stone' : 'air', boundingBox: Math.floor(p.x) === 2 ? 'block' : 'empty' }),
    };
    const behindWall = { id: 1, name: 'zombie', position: new Vec3(4.5, 64, 0.5) };
    const inOpen = { id: 2, name: 'zombie', position: new Vec3(-7.5, 64, 0.5) };
    const list = threatsNear([behindWall, inOpen], bot.entity.position, 12, new Map(), 0, bot.entity, 0, bot);
    expect(list.map((t) => t.entity.id)).toEqual([2, 1]);
  });
});

describe('tick-level melee, bow, and ledge-safe backoff', () => {
  it('allows jump crits only on ground, healthy, and with headroom', () => {
    const baseBot = (over: Record<string, unknown> = {}): any => ({
      health: 20,
      entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
      ...over,
    });
    expect(canJumpCrit(baseBot())).toBe(true);
    expect(canJumpCrit(baseBot({ health: 6 }))).toBe(false);
    expect(canJumpCrit(baseBot({ entity: { position: new Vec3(0.5, 64, 0.5), onGround: false } }))).toBe(false);
    expect(canJumpCrit(baseBot({ blockAt: (p: Vec3) => ({ name: p.y >= 66 ? 'stone' : 'air', boundingBox: p.y >= 66 ? 'block' : 'empty' }) }))).toBe(false);
  });

  it('detects bow + arrows readiness', () => {
    expect(hasBowAndArrows({ heldItem: { name: 'bow' }, inventory: { items: () => [{ name: 'arrow', count: 4 }] } } as any)).toBe(true);
    expect(hasBowAndArrows({ heldItem: { name: 'bow' }, inventory: { items: () => [] } } as any)).toBe(false);
  });

  it('stops creeperBackStep when a drop lies behind the bot', () => {
    const states: Record<string, boolean> = {};
    const bot: any = {
      entity: { position: new Vec3(2.5, 64, 0.5), yaw: 0 },
      blockAt: (p: Vec3) => ({ name: p.x < 2 ? 'air' : p.y < 64 ? 'stone' : 'air', boundingBox: p.x >= 2 && p.y < 64 ? 'block' : 'empty' }),
      setControlState: (k: string, v: boolean) => {
        states[k] = v;
      },
    };
    creeperBackStep(bot, new Vec3(4.5, 64, 0.5));
    expect(states.back).toBe(false);
  });
});
