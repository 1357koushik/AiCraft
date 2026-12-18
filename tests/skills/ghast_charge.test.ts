import { describe, expect, it } from 'vitest';
import { isCharging, pickGhastRimDodge, pickSaferRimCell, safeFireballSidestep, shouldStepOffRimNow } from '../../src/reflexes/breath_guard.js';

describe('isCharging (a ghast about to fire)', () => {
  it('reads the is_charging flag, metadata 16', () => {
    const meta: any[] = [];
    meta[16] = true;
    expect(isCharging({ metadata: meta })).toBe(true);
    meta[16] = false;
    expect(isCharging({ metadata: meta })).toBe(false);
    expect(isCharging({})).toBe(false);
  });

  it('picks a safer neighbor off a bridge tip or crater rim', () => {
    const bridge = (x: number, y: number, z: number) => (y === 80 && z === 87 && x <= 106 ? { name: 'netherrack', boundingBox: 'block' } : null);
    // At tip x=106 (7 drop neighbors), steps back onto bridge x=105 (6 drop neighbors).
    expect(pickSaferRimCell(bridge, { x: 106, y: 81, z: 87 })).toEqual({ x: 105, y: 81, z: 87 });
    // Safe flat shelf has no drops so returns null.
    const flat = (_x: number, y: number) => (y === 80 ? { name: 'netherrack', boundingBox: 'block' } : null);
    expect(pickSaferRimCell(flat, { x: 100, y: 81, z: 87 })).toBeNull();
  });

  it('requires 4 blocks of unobstructed floor before sidestepping a fireball', () => {
    const ledge = (x: number, y: number) => (y === 69 && x <= 3 ? { name: 'netherrack', boundingBox: 'block' } : null);
    expect(safeFireballSidestep(ledge, { x: 0.5, y: 70, z: 0.5 }, 1, 0)).toBe(false);
    const wide = (x: number, y: number) => (y === 69 && x <= 5 ? { name: 'netherrack', boundingBox: 'block' } : null);
    expect(safeFireballSidestep(wide, { x: 0.5, y: 70, z: 0.5 }, 1, 0)).toBe(true);
    const walled = (x: number, y: number) => (y === 69 || (x === 2 && y === 71) ? { name: 'netherrack', boundingBox: 'block' } : null);
    expect(safeFireballSidestep(walled, { x: 0.5, y: 70, z: 0.5 }, 1, 0)).toBe(false);
  });

  it('yields ambient rim stepping while fight, flee, eat, or lava already holds the body', () => {
    expect(shouldStepOffRimNow(true, 3000, true, null)).toBe(true);
    expect(shouldStepOffRimNow(true, 3000, true, 'fight')).toBe(false);
    expect(shouldStepOffRimNow(true, 3000, true, 'flee')).toBe(false);
    expect(shouldStepOffRimNow(false, 3000, true, null)).toBe(false);
  });

  it('dodges sideways along a 1-wide Nether rim when a ghast charges and no safer cell exists', () => {
    // 1-wide ledge running along z at x=130, ghast straight east at x=150.
    const ridge = (x: number, y: number) => (x === 130 && y === 81 ? { name: 'netherrack', boundingBox: 'block' } : null);
    expect(pickSaferRimCell(ridge, { x: 130, y: 82, z: 58 })).toBeNull();
    const dodge = pickGhastRimDodge(ridge, { x: 130, y: 82, z: 58 }, { x: 150, z: 58 });
    expect(dodge).toEqual({ x: 130, y: 82, z: 59 });
  });
});
