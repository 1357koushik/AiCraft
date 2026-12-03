import { describe, it, expect } from 'vitest';
import { body } from '../../src/reflexes/body.js';

describe('who holds the body', () => {
  it('stays held until every reflex that took it lets go, whatever order they finish in', () => {
    body.takeover('fall');
    body.takeover('breath');
    body.release('fall');
    expect(body.reflexActive).toBe(true);
    expect(body.reason).toBe('breath');
    body.release('breath');
    expect(body.reflexActive).toBe(false);
  });

  it('ignores a release from a reflex that does not hold it', () => {
    body.takeover('void');
    body.release('eat');
    expect(body.reflexActive).toBe(true);
    body.release('void');
    expect(body.reflexActive).toBe(false);
  });
});
