/**
 * Explicit priority state machine with hysteresis and strict single-owner leasing
 * for survival reflexes (`lava`, `drowning`, `explosive`, `flee`, `pillar`, `cover`, `fight`, `eat`, `shield`, `idle`).
 *
 * Replaces colliding bare numeric thresholds with separate enter/exit bands so reflexes
 * cannot fight each other or leave dead-zone gaps.
 */

export type ReflexState =
  | 'void'
  | 'fall'
  | 'ledge'
  | 'lava'
  | 'fire'
  | 'breath'
  | 'drowning'
  | 'explosive'
  | 'flee'
  | 'pillar'
  | 'cover'
  | 'fight'
  | 'eat'
  | 'shield'
  | 'idle';

export const REFLEX_PRIORITY: Record<ReflexState, number> = {
  void: 120,
  fall: 115,
  ledge: 110,
  lava: 100,
  fire: 95,
  breath: 92,
  drowning: 90,
  explosive: 80,
  flee: 70,
  pillar: 65,
  cover: 60,
  fight: 50,
  eat: 40,
  shield: 30,
  idle: 0,
};

/** Separate enter/exit hysteresis bands preventing rapid oscillation. */
export const HYSTERESIS = {
  drownEnterOxygen: 15,
  drownExitOxygen: 18,
  eatEnterFood: 14,
  eatEnterRegenFood: 18,
  eatExitFood: 19,
  /** HP cushion above fight-break/flee-enter threshold before re-engaging a fight after fleeing. */
  fleeExitHealthMargin: 2,
} as const;

export interface ReflexSignals {
  inLava: boolean;
  underwater: boolean;
  oxygenLevel: number;
  hurtRecentlyUnderwater: boolean;
  explosiveEmergency: boolean;
  health: number;
  food: number;
  /** Threat currently present in range. */
  threatNear: boolean;
  /** Health threshold below which the bot breaks off fighting and flees (0 = stand and fight). */
  fleeEnterHealth: number;
  /** True when the bot is cornered and cannot flee. */
  cornered: boolean;
  /** True when a ranged attacker or hard hitter warrants raising the shield. */
  shieldNeeded: boolean;
  /** True when eating under pressure is safe enough right now. */
  canEat: boolean;
}

export interface StateTransition {
  prev: ReflexState;
  next: ReflexState;
  changed: boolean;
  reason: string;
}

/** Pure priority + hysteresis evaluator returning the single winning reflex state. */
export function selectReflexState(current: ReflexState, s: ReflexSignals): ReflexState {
  if (s.inLava) return 'lava';

  if (s.underwater) {
    const enterDrown = s.oxygenLevel < HYSTERESIS.drownEnterOxygen || s.hurtRecentlyUnderwater;
    const stayDrown = current === 'drowning' && s.oxygenLevel < HYSTERESIS.drownExitOxygen;
    if (enterDrown || stayDrown) return 'drowning';
  }

  if (s.explosiveEmergency) return 'explosive';

  // Hysteresis between flee and fight: exit flee only once health recovers +2 HP above enter threshold (or threat leaves / cornered).
  if (s.threatNear && !s.cornered && s.fleeEnterHealth > 0) {
    const enterFlee = s.health <= s.fleeEnterHealth;
    const stayFlee = current === 'flee' && s.health < s.fleeEnterHealth + HYSTERESIS.fleeExitHealthMargin;
    if (enterFlee || stayFlee) return 'flee';
  }

  if (s.threatNear) {
    return 'fight';
  }

  if (s.canEat && s.food < 20) {
    const enterEat = s.food <= HYSTERESIS.eatEnterFood || (s.health < 20 && s.food < HYSTERESIS.eatEnterRegenFood);
    const stayEat =
      current === 'eat' &&
      (s.food < HYSTERESIS.eatExitFood || (s.health < 20 && s.food < HYSTERESIS.eatEnterRegenFood));
    if (enterEat || stayEat) return 'eat';
  }

  if (s.shieldNeeded) return 'shield';
  return 'idle';
}

/** Returns true if `candidate` is allowed to take ownership from `owner` under strict single-owner priority leasing. */
export function canPreemptReflex(owner: ReflexState | string | null, candidate: ReflexState | string): boolean {
  if (!owner || owner === 'idle') return true;
  if (owner === candidate) return true;
  const ownerPrio = REFLEX_PRIORITY[owner as ReflexState] ?? 0;
  const candPrio = REFLEX_PRIORITY[candidate as ReflexState] ?? 0;
  return candPrio > ownerPrio;
}

/** Stateful single-owner reflex controller enforcing priority preemption and hysteresis. */
export class ReflexStateMachine {
  private _state: ReflexState = 'idle';

  get state(): ReflexState {
    return this._state;
  }

  /** Evaluates `signals` and transitions if priority or hysteresis allows it. */
  step(signals: ReflexSignals): StateTransition {
    const prev = this._state;
    const next = selectReflexState(prev, signals);
    const changed = next !== prev;
    this._state = next;
    return {
      prev,
      next,
      changed,
      reason: changed ? `${prev} -> ${next}` : `stay ${next}`,
    };
  }

  /** Explicitly tries to acquire a named reflex lease; refuses lower-priority collisions. */
  tryAcquire(reason: string): boolean {
    const mapped = (reason in REFLEX_PRIORITY ? reason : 'idle') as ReflexState;
    if (!canPreemptReflex(this._state, mapped)) return false;
    this._state = mapped;
    return true;
  }

  release(reason?: string): void {
    if (!reason || this._state === reason || this._state === 'idle') {
      this._state = 'idle';
    }
  }

  reset(): void {
    this._state = 'idle';
  }
}
