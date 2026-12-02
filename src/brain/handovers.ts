import type { Bot } from 'mineflayer';

/**
 * Counts items other players picked up, from the server's collect packets, so a done-condition such as
 * "OwnerPlayer has received 5 oak_log" is decided by code from server evidence, not by the LLM. Only pickups
 * after install() count: a task's tally starts at zero.
 */
export type GivenFn = (player: string, item: string) => number;

export class HandoverTally {
  private readonly counts = new Map<string, number>();
  private readonly onCollect = (p: any) => {
    const collected = this.bot.entities[p.collectedEntityId] as any;
    if (collected?.name !== 'item') return;
    const item = collected.getDroppedItem?.()?.name;
    if (!item) return;
    const collector = this.bot.entities[p.collectorEntityId] as any;
    const player = collector?.type === 'player' ? collector.username : undefined;
    if (!player || player === this.bot.username) return;
    const key = `${player}\u0000${item}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + Number(p.pickupItemCount ?? collected.getDroppedItem?.()?.count ?? 1));
  };

  constructor(private readonly bot: Bot) {
    (bot as any)._client?.on?.('collect', this.onCollect);
  }

  readonly given: GivenFn = (player, item) => this.counts.get(`${player}\u0000${item.replace(/^minecraft:/, '')}`) ?? 0;

  dispose(): void {
    (this.bot as any)._client?.off?.('collect', this.onCollect);
  }
}

export type KilledFn = (mob: string) => number;

/** A death this soon after one of the bot's own hits is the bot's kill. */
const KILL_WINDOW_MS = 3000;

/**
 * Counts mobs the bot killed during a task, whoever drove the swing (a skill or a fight reflex), so "kill that
 * zombie" is done when the zombie dies to the bot even if a reflex got there first. A kill is a death right after the
 * bot's own hit on that entity, as in guard and hunt; a despawn or an unloaded chunk is not one.
 */
export class KillTally {
  private readonly counts = new Map<string, number>();
  private readonly lastHit = new Map<number, number>();
  private readonly counted = new Set<number>();
  private readonly originalAttack: any;
  private readonly onDead = (e: any) => {
    const at = this.lastHit.get(e?.id);
    if (!e?.name || at === undefined || Date.now() - at > KILL_WINDOW_MS || this.counted.has(e.id)) return;
    this.counted.add(e.id);
    this.counts.set(e.name, (this.counts.get(e.name) ?? 0) + 1);
  };

  constructor(private readonly bot: Bot) {
    const b: any = bot;
    this.originalAttack = b.attack;
    if (typeof this.originalAttack === 'function') {
      b.attack = (target: any, ...rest: any[]) => {
        if (target?.id !== undefined) this.lastHit.set(target.id, Date.now());
        return this.originalAttack.call(bot, target, ...rest);
      };
    }
    bot.on?.('entityDead', this.onDead);
  }

  readonly killed: KilledFn = (mob) => this.counts.get(mob.replace(/^minecraft:/, '')) ?? 0;

  dispose(): void {
    // Skills that wrap attack themselves restore what they found, so by now attack is ours again.
    if (typeof this.originalAttack === 'function') (this.bot as any).attack = this.originalAttack;
    this.bot.off?.('entityDead', this.onDead);
  }
}

export type AdvancementFn = (id: string) => boolean;

/**
 * Tracks earned advancements from the server's `advancements` packet (and announcement chat lines),
 * so `done_when: { advancement: "story/upgrade_tools" }` works without RCON.
 */
export class AdvancementTally {
  private readonly reqs = new Map<string, string[][]>();
  private readonly doneCriteria = new Map<string, Set<string>>();
  private readonly titles = new Set<string>();

  private readonly onAdvancements = (p: any) => {
    if (p?.reset) {
      this.reqs.clear();
      this.doneCriteria.clear();
    }
    for (const entry of p?.advancementMapping ?? []) {
      const k = String(entry?.key ?? '').replace(/^minecraft:/, '');
      const req = entry?.value?.requirements;
      if (k && Array.isArray(req)) this.reqs.set(k, req);
    }
    for (const k of p?.identifiers ?? []) {
      const clean = String(k).replace(/^minecraft:/, '');
      this.reqs.delete(clean);
      this.doneCriteria.delete(clean);
    }
    for (const prog of p?.progressMapping ?? []) {
      const k = String(prog?.key ?? '').replace(/^minecraft:/, '');
      if (!k) continue;
      let set = this.doneCriteria.get(k);
      if (!set) {
        set = new Set<string>();
        this.doneCriteria.set(k, set);
      }
      for (const c of prog?.value ?? []) {
        const id = c?.criterionIdentifier;
        if (id && c?.criterionProgress !== undefined && c?.criterionProgress !== null) set.add(id);
      }
    }
  };

  private readonly onMessage = (msg: string) => {
    const m = msg.match(/has (?:made the advancement|completed the challenge|reached the goal) \[([^\]]+)\]/);
    if (m && msg.startsWith(this.bot.username ?? '')) this.titles.add(m[1].trim().toLowerCase());
  };

  constructor(private readonly bot: Bot) {
    (bot as any)._client?.on?.('advancements', this.onAdvancements);
    bot.on?.('messagestr', this.onMessage);
  }

  readonly has: AdvancementFn = (id) => {
    const clean = id.replace(/^minecraft:/, '');
    if (this.titles.has(clean.toLowerCase())) return true;
    const criteria = this.doneCriteria.get(clean);
    if (!criteria?.size) return false;
    const req = this.reqs.get(clean);
    if (!req || !req.length) return criteria.size > 0;
    return req.every((group) => group.some((c) => criteria.has(c)));
  };

  dispose(): void {
    (this.bot as any)._client?.off?.('advancements', this.onAdvancements);
    this.bot.off?.('messagestr', this.onMessage);
  }
}
