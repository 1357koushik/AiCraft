import { describe, expect, it } from 'vitest';
import { isCharging } from '../../src/reflexes/breath_guard.js';

describe('isCharging (a ghast about to fire)', () => {
  it('reads the is_charging flag, metadata 16', () => {
    const meta: any[] = [];
    meta[16] = true;
    expect(isCharging({ metadata: meta })).toBe(true);
    meta[16] = false;
    expect(isCharging({ metadata: meta })).toBe(false);
    expect(isCharging({})).toBe(false);
  });
});
