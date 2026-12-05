import { describe, expect, it } from 'vitest';
import { isCharging, pickSaferRimCell } from '../../src/reflexes/breath_guard.js';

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
});
