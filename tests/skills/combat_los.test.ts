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

  it('uses line of sight to break a tie between equally close threats, not to override arrival time', () => {
    const bot: any = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p: Vec3) => ({ name: Math.floor(p.x) === 2 ? 'stone' : 'air', boundingBox: Math.floor(p.x) === 2 ? 'block' : 'empty' }),
    };
    const behindWall = { id: 1, name: 'zombie', position: new Vec3(6.5, 64, 0.5) };
    const inOpen = { id: 2, name: 'zombie', position: new Vec3(-5.5, 64, 0.5) };
    expect(threatsNear([behindWall, inOpen], bot.entity.position, 12, new Map(), 0, bot.entity, 0, bot).map((t) => t.entity.id)).toEqual([2, 1]);
    // A nearer zombie behind a wall still arrives first.
    const nearer = { id: 3, name: 'zombie', position: new Vec3(4.5, 64, 0.5) };
    expect(threatsNear([nearer, inOpen], bot.entity.position, 12, new Map(), 0, bot.entity, 0, bot).map((t) => t.entity.id)).toEqual([3, 2]);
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

describe('fight reflex hand-over and sprint reset', () => {
  const at = (x: number, z: number) => new Vec3(x, 64, z);
  const botWith = (entities: any[]): any => {
    const self = { position: at(0.5, 0.5) };
    return { entity: self, entities: Object.fromEntries([[0, self], ...entities.map((e, i) => [i + 1, e])]) };
  };

  it('leaves an unlit creeper within 6 blocks to guard, but only while guard runs', async () => {
    const { creeperForGuard } = await import('../../src/reflexes/guard.js');
    const creeper = { name: 'creeper', position: at(5.5, 0.5), metadata: [] };
    expect(creeperForGuard(botWith([creeper]), 'guard')).toBe(true);
    expect(creeperForGuard(botWith([creeper]), 'mine')).toBe(false);
    expect(creeperForGuard(botWith([creeper]), null)).toBe(false);
    expect(creeperForGuard(botWith([{ ...creeper, position: at(8.5, 0.5) }]), 'guard')).toBe(false);
    // A lit fuse is the flee reflex's business, not a hand-over.
    const lit = { ...creeper, metadata: Object.assign([], { 16: { value: 1 } }) };
    expect(creeperForGuard(botWith([lit]), 'guard')).toBe(false);
  });

  it('meleeStrike only does the sprint reset when the bot is walking in', async () => {
    const { meleeStrike } = await import('../../src/reflexes/combat.js');
    const make = (forward: boolean) => {
      const calls: Array<[string, boolean]> = [];
      const bot: any = {
        entity: { position: at(0.5, 0.5) },
        getControlState: (c: string) => (c === 'forward' ? forward : false),
        setControlState: (c: string, v: boolean) => calls.push([c, v]),
        attack: () => undefined,
      };
      return { bot, calls };
    };
    const target: any = { position: at(2.5, 0.5), isValid: true };
    const still = make(false);
    expect(await meleeStrike(still.bot, target, { sprintReset: true })).toBe(true);
    expect(still.calls.filter(([c]) => c === 'sprint')).toEqual([]);
    const walking = make(true);
    await meleeStrike(walking.bot, target, { sprintReset: true });
    expect(walking.calls.filter(([c]) => c === 'sprint')).toEqual([['sprint', false], ['sprint', true], ['sprint', false]]);
  });
});

describe('bowAim', () => {
  /** Flies an arrow (vanilla physics) from `from` with mineflayer yaw/pitch and returns its closest pass to the moving target. */
  const closestPass = async (from: Vec3, target: Vec3, aim: { yaw: number; pitch: number }, vel = new Vec3(0, 0, 0)) => {
    const { ARROW } = await import('../../src/reflexes/combat.js');
    let p = from.clone();
    let v = new Vec3(-Math.sin(aim.yaw) * Math.cos(aim.pitch), Math.sin(aim.pitch), -Math.cos(aim.yaw) * Math.cos(aim.pitch)).scaled(ARROW.speed);
    let best = Infinity;
    for (let t = 1; t <= 200; t++) {
      // Check along each tick's segment, against where the target is at that tick.
      for (let s = 0; s <= 10; s++) {
        const q = p.plus(v.scaled(s / 10));
        best = Math.min(best, q.distanceTo(target.plus(vel.scaled(t - 1 + s / 10))));
      }
      p = p.plus(v);
      v = new Vec3(v.x * ARROW.drag, v.y * ARROW.drag - ARROW.gravity, v.z * ARROW.drag);
    }
    return best;
  };

  it('lands within a block at 20, 40 and 60 blocks, and on a crystal 30 blocks up', async () => {
    const { bowAim } = await import('../../src/reflexes/combat.js');
    const from = new Vec3(0, 65.6, 0);
    for (const target of [new Vec3(20, 65, 0), new Vec3(0, 65, -40), new Vec3(42, 66, 42.4), new Vec3(18, 95.6, 10)]) {
      const aim = bowAim(from, target)!;
      expect(aim).not.toBeNull();
      expect(await closestPass(from, target, aim)).toBeLessThan(1);
    }
  });

  it('leads a target that is moving', async () => {
    const { bowAim } = await import('../../src/reflexes/combat.js');
    const from = new Vec3(0, 65.6, 0);
    const target = new Vec3(30, 66, 0);
    const vel = new Vec3(0, 0, 0.25);
    const aim = bowAim(from, target, vel)!;
    expect(await closestPass(from, target, aim, vel)).toBeLessThan(1);
    // Aiming where it is now would miss.
    expect(await closestPass(from, target, bowAim(from, target)!, vel)).toBeGreaterThan(1);
  });

  it('returns null when the target is beyond an arrow\'s reach', async () => {
    const { bowAim } = await import('../../src/reflexes/combat.js');
    expect(bowAim(new Vec3(0, 65, 0), new Vec3(300, 65, 0))).toBeNull();
    expect(bowAim(new Vec3(0, 65, 0), new Vec3(5, 140, 0))).toBeNull();
  });

  it('shootBowAt keeps its range limits: 28 blocks normally, 60 with longRange', async () => {
    const { shootBowAt } = await import('../../src/reflexes/combat.js');
    const looks: unknown[] = [];
    const bot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      inventory: { items: () => [{ name: 'bow', count: 1 }, { name: 'arrow', count: 16 }] },
      look: async (...a: unknown[]) => looks.push(a),
      activateItem: () => undefined,
      deactivateItem: () => undefined,
    };
    const far = { position: new Vec3(40, 64, 0), height: 1.8, isValid: true } as any;
    expect(await shootBowAt(bot, far, 0)).toBe(false);
    expect(await shootBowAt(bot, far, 0, { longRange: true })).toBe(true);
    expect(looks.length).toBeGreaterThan(0);
  });
});

describe('eat reflex', () => {
  it('eats to heal when hurt and too hungry to regenerate, but never with a threat close', async () => {
    const { shouldEat } = await import('../../src/reflexes/guard.js');
    expect(shouldEat(20, 14, false)).toBe(true); // hungry
    expect(shouldEat(20, 16, false)).toBe(false); // full health, food fine
    expect(shouldEat(11, 16, false)).toBe(true); // the guard_night run: hurt, food 16, no healing
    expect(shouldEat(11, 18, false)).toBe(false); // already healing
    expect(shouldEat(5, 10, true)).toBe(false); // a mob is near
    expect(shouldEat(5, 20, false)).toBe(false); // cannot eat at full food
  });
});

describe('creepers while guarding', () => {
  it('leaves an unlit creeper at 2 to 3 blocks to guard, but a lit one is always an emergency', async () => {
    const { creeperIsEmergency } = await import('../../src/reflexes/guard.js');
    expect(creeperIsEmergency({ fusing: false, d: 2.6, guarding: false })).toBe(true);
    expect(creeperIsEmergency({ fusing: false, d: 4.2, guarding: false, los: true })).toBe(true);
    expect(creeperIsEmergency({ fusing: false, d: 4.2, guarding: false, los: false })).toBe(false);
    expect(creeperIsEmergency({ fusing: false, d: 2.6, guarding: true })).toBe(false);
    expect(creeperIsEmergency({ fusing: false, d: 1.5, guarding: true })).toBe(true);
    expect(creeperIsEmergency({ fusing: true, d: 9, guarding: true })).toBe(true);
    expect(creeperIsEmergency({ fusing: true, d: 13, guarding: false })).toBe(false);
  });

  it('never flees a lit creeper toward the owner it is guarding', async () => {
    const { fleeHeadings } = await import('../../src/reflexes/guard.js');
    // guard_night seed 7: owner at x 97.5, bot 2 blocks east of them, creeper further east. Straight away from the
    // creeper is west, past the owner; that heading must not come first.
    const me = { x: 99.5, z: 115.5 };
    const owner = { x: 97.5, z: 115.5 };
    const away = { x: -1, z: 0 };
    const [first] = fleeHeadings(me, away, owner);
    const end = { x: me.x + first.dx * 4, z: me.z + first.dz * 4 };
    expect(Math.hypot(end.x - owner.x, end.z - owner.z)).toBeGreaterThanOrEqual(2 - 0.5);
    expect(first.dx).toBeGreaterThan(-0.9); // not straight west
    // With nothing to protect, straight away comes first.
    expect(fleeHeadings(me, away, null)[0].dx).toBeCloseTo(-1);
  });
});

describe('eating under pressure', () => {
  it('eats at low health when the nearest mob is at least 5 blocks off, instead of fleeing hungry forever', async () => {
    const { shouldEatUnderPressure } = await import('../../src/reflexes/guard.js');
    // The guard_night_kit death: health 6, food 13, a zombie trailing a few blocks behind.
    expect(shouldEatUnderPressure(6, 13, 6)).toBe(true);
    expect(shouldEatUnderPressure(6, 13, 3)).toBe(false); // too close: 1.6 s of eating is a free hit
    expect(shouldEatUnderPressure(14, 13, 6)).toBe(false); // not low enough to stop and eat with a mob about
    expect(shouldEatUnderPressure(6, 20, 6)).toBe(false); // cannot eat at full food
    expect(shouldEatUnderPressure(6, 13, null)).toBe(true);
    expect(shouldEatUnderPressure(6, 13, 8, true)).toBe(false); // do not drop shield to eat in open view of a shooter
  });

  it('does not self-deadlock waitForRelease inside body.runAsReflex', async () => {
    const { body } = await import('../../src/reflexes/body.js');
    body.takeover('cover');
    try {
      let insideResolved = false;
      await body.runAsReflex(async () => {
        await body.waitForRelease();
        insideResolved = true;
      });
      expect(insideResolved).toBe(true);
    } finally {
      body.release('cover');
    }
  });
});

describe('bare-handed fights', () => {
  it('steps away from a healthy mob without a weapon, but finishes off a nearly dead one', async () => {
    const { worthBrawling } = await import('../../src/reflexes/guard.js');
    expect(worthBrawling(true, { health: 20 })).toBe(true);
    expect(worthBrawling(false, { health: 20 })).toBe(false); // fists do 1 damage: 20 punches against a zombie
    expect(worthBrawling(false, { health: 3 })).toBe(true);
    expect(worthBrawling(false, {})).toBe(false); // health unknown: do not assume it is weak
  });
});

describe('what counts as something to fight with', () => {
  it('fights with a stone-or-better pickaxe, and steps away only empty-handed', async () => {
    const { hasFightingItem } = await import('../../src/reflexes/guard.js');
    const bot = (names: string[]): any => ({ inventory: { items: () => names.map((name) => ({ name })) } });
    expect(hasFightingItem(bot(['iron_pickaxe', 'torch']))).toBe(true); // the diamond-armor kit: fleeing in a cave killed it
    expect(hasFightingItem(bot(['wooden_pickaxe', 'cobblestone']))).toBe(false);
    expect(hasFightingItem(bot(['cobblestone']))).toBe(false); // shelter_adjacent: nothing to fight with
    expect(hasFightingItem(bot(['stone_sword']))).toBe(true);
  });
});
