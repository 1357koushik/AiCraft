import { EventEmitter } from 'events';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who is driving the body right now: a skill, or a reflex that took over to keep the bot alive.
 *
 * A reflex takes over, stops the pathfinder and digging, does its job, and releases. Skills do not fail
 * because of that: helpers such as world.goTo see `reflexActive`, wait for the release, and carry on.
 * This is the "pause and resume" from ROADMAP.md Phase 1. One bot per process, so one instance.
 */
export interface ReflexTransition {
  at: string;
  event: 'takeover' | 'release' | 'dropped';
  reason: string;
  heldMs?: number;
}

export interface ActiveStepInfo {
  index: number;
  total: number;
  skill: string;
  args: Record<string, unknown>;
  startedAt: string;
  startedAtMs: number;
}

const MAX_RECENT_TRANSITIONS = 30;

class BodyControl extends EventEmitter {
  /**
   * Every reflex holding the body, in the order they took it. One reflex finishing used to free a body another still
   * held: a breath step-out ending mid-fall let the dragon fight swing, swapping the sword in for the clutch's bucket.
   */
  private holders: string[] = [];
  /** When each hold was taken, in step with `holders`. */
  private since: number[] = [];
  /** Tracks calls running inside an active reflex so place/dig wrappers only pause skills, never the reflex itself. */
  private reflexScope = new AsyncLocalStorage<boolean>();
  /** Holds that outlived MAX_HOLD_MS and were dropped, for the log. */
  dropped: Array<{ reason: string; heldMs: number }> = [];
  /** Ring buffer of recent reflex body transitions for watchdog dumps. */
  recentTransitions: ReflexTransition[] = [];
  private releasedAt = 0;
  /** The skill running now (set by runSkill), so a reflex can leave some work to it: guard handles creepers. */
  activeSkill: string | null = null;
  /** Live nested skill call stack (outermost first), maintained by runSkill. */
  skillStack: string[] = [];
  /** Active plan step metadata, maintained by runPlan. */
  activeStep: ActiveStepInfo | null = null;
  /** Active cooking station name ('furnace'|'smoker'|'blast_furnace') while smelting, maintained by use_station. */
  activeStation: string | null = null;
  /** What guard is protecting (the owner or a spot), so a flee never leads a mob there. Null when not guarding. */
  guardSpot: { x: number; y: number; z: number } | null = null;
  /**
   * Set by a skill that is getting the bot out of a mob's reach (shelter pillaring up): the fight reflex starts no
   * fight meanwhile, since a bare-handed brawl drags the bot off and spoils every block placement. Fleeing still runs.
   */
  holdFight = false;
  /** Set while dashing into an already-built shelter so cover does not freeze the bot in the open on fire. */
  holdCover = false;
  /** Set while a skill deliberately bridges over the void: the void guard does not stop its steps (its rescue placing still runs). */
  bridging = false;

  get reflexActive(): boolean {
    this.dropStale();
    return this.holders.length > 0;
  }

  private recordTransition(event: ReflexTransition['event'], reason: string, heldMs?: number): void {
    this.recentTransitions.push({
      at: new Date().toISOString(),
      event,
      reason,
      ...(heldMs !== undefined ? { heldMs } : {}),
    });
    if (this.recentTransitions.length > MAX_RECENT_TRANSITIONS) {
      this.recentTransitions.splice(0, this.recentTransitions.length - MAX_RECENT_TRANSITIONS);
    }
  }

  /** Snapshot of all current body holders (bottom to top). */
  get activeHolders(): string[] {
    this.dropStale();
    return [...this.holders];
  }

  /**
   * Drops holds older than MAX_HOLD_MS. No reflex needs the body that long; one that never let go (a block placement
   * awaiting an update that never came) stood the bot still until a zombie killed it, and every skill waited on it.
   */
  private dropStale(now = Date.now()): void {
    for (let i = this.holders.length - 1; i >= 0; i--) {
      if (now - this.since[i] <= MAX_HOLD_MS) continue;
      const heldMs = now - this.since[i];
      const reason = this.holders[i];
      this.dropped.push({ reason, heldMs });
      this.recordTransition('dropped', reason, heldMs);
      this.emit('dropped', reason, heldMs);
      this.holders.splice(i, 1);
      this.since.splice(i, 1);
      if (!this.holders.length) {
        this.releasedAt = now;
        this.emit('release');
      }
    }
  }

  /** The reflex that took the body last, or null. */
  get reason(): string | null {
    return this.holders[this.holders.length - 1] ?? null;
  }

  /** True if a reflex let go within the last `ms`; a goto that failed just now was probably stopped by it. */
  releasedWithin(ms: number): boolean {
    return Date.now() - this.releasedAt <= ms;
  }

  takeover(reason: string): void {
    this.holders.push(reason);
    this.since.push(Date.now());
    this.recordTransition('takeover', reason);
    this.emit('takeover', reason);
  }

  /** Lets go of one hold: `reason`'s when given, else the latest. The body is free once no reflex holds it. */
  release(reason?: string): void {
    if (!this.holders.length) return;
    const i = reason === undefined ? this.holders.length - 1 : this.holders.lastIndexOf(reason);
    if (i < 0) return;
    const releasedReason = this.holders[i];
    const heldMs = Date.now() - this.since[i];
    this.holders.splice(i, 1);
    this.since.splice(i, 1);
    this.recordTransition('release', releasedReason, heldMs);
    if (this.holders.length) return;
    this.releasedAt = Date.now();
    this.emit('release');
  }

  /** True when the current async call chain runs inside a reflex (`runAsReflex`). */
  get insideReflex(): boolean {
    return this.reflexScope.getStore() === true;
  }

  /** Marks an async reflex handler so skill pause wrappers inside `fn` do not wait on `waitForRelease()`. */
  runAsReflex<T>(fn: () => Promise<T>): Promise<T> {
    return this.reflexScope.run(true, fn);
  }

  /** Resolves when no reflex holds the body (immediately if none does), or when `signal` aborts. */
  waitForRelease(signal?: AbortSignal): Promise<void> {
    if (!this.holders.length || this.insideReflex) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.off('release', done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      this.on('release', done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/** The longest a reflex may hold the body before the hold is dropped. */
export const MAX_HOLD_MS = 60000;

export const body = new BodyControl();
