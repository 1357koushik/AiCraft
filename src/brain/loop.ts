import type { Bot } from 'mineflayer';
import { AdvancementFn, AdvancementTally, HandoverTally, KillTally, GivenFn, KilledFn } from './handovers.js';
import { Vec3 } from 'vec3';
import { runPlan, runSkill, SkillRegistry, StepPlan, StepRecord } from '../skills/contract.js';
import { parseComparison, compare } from '../oracle/expect.js';
import { ChatClient } from './llm_client.js';
import { formatTaskNotes, parseDecision, planRunsUntilStopped, DoneWhen } from './decision.js';
import { watchDeaths, whyNotRecoverable, describeItems, DeathRecord } from '../survival/deaths.js';
import { recoverItemsSkill } from '../skills/recover_items.js';
import { systemPrompt, userBrief, RequirementsSource, BriefState } from './brief.js';
import { waysToGet } from './requirements.js';

/**
 * The decision loop (ROADMAP.md section 4). The LLM chooses step plans; code runs them and calls the LLM
 * again only when something needs deciding: the plan finished, a step did not finish, or the task is new.
 * Never on a timer.
 */

export interface BrainOptions {
  bot: Bot;
  task: string;
  /** Name of the player the task comes from, shown in the brief together with where that player is. */
  owner?: string;
  registry: SkillRegistry;
  llm: ChatClient;
  signal: AbortSignal;
  log: (line: string) => void;
  requirements?: RequirementsSource;
  /** Most LLM calls for this task. When used up, the bot stops and reports. */
  callBudget?: number;
  /** Decisions in a row without progress before the loop gives up. */
  stallLimit?: number;
  /** Writes every prompt and reply here, for replay and debugging. */
  record?: (entry: Record<string, unknown>) => void;
  /** Why the LLM is asked, for the first decision (default "This is a new task."). */
  trigger?: string;
}

export interface BrainResult {
  outcome: 'done' | 'answered' | 'gave_up' | 'asked_owner' | 'budget_exhausted' | 'stalled' | 'cancelled' | 'llm_error' | 'standing';
  message: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  llmMs: number;
  steps: StepRecord[];
  doneWhen?: DoneWhen;
  notes: string;
  /** For outcome "standing": the plan the companion keeps and runs again, and when. */
  standing?: StandingPlan;
}

export interface StandingPlan {
  plan: StepPlan;
  everyMinutes?: number;
  when?: 'night' | 'day';
  /** The plan never ends by itself (guard or follow with no minutes). */
  untilStopped: boolean;
}

function inventory(bot: Bot): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of bot.inventory.items()) out[it.name] = (out[it.name] ?? 0) + it.count;
  return out;
}

/** Compares a block with "name" or "name[prop=value,...]"; every listed property must match. */
function blockMatches(bot: Bot, x: number, y: number, z: number, want: string): boolean | null {
  const b = bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)));
  if (!b) return null; // not loaded: can't tell from here
  const m = want.replace(/^minecraft:/, '').match(/^([a-z0-9_]+)(?:\[(.*)\])?$/);
  if (!m) return false;
  const [, name, props] = m;
  if (name === 'air') return b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air';
  if (b.name !== name) return false;
  if (!props) return true;
  const actual: Record<string, unknown> = (b as any).getProperties?.() ?? {};
  return props.split(',').every((kv) => {
    const [k, v] = kv.split('=').map((t) => t.trim());
    return String(actual[k]) === v;
  });
}

function regionMismatches(bot: Bot, r: NonNullable<DoneWhen['region']>): number {
  const lo = [0, 1, 2].map((i) => Math.floor(Math.min(r.from[i], r.to[i])));
  const hi = [0, 1, 2].map((i) => Math.floor(Math.max(r.from[i], r.to[i])));
  const vol = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
  if (vol > 4096) return 1;
  let bad = 0;
  for (let x = lo[0]; x <= hi[0]; x++) {
    for (let y = lo[1]; y <= hi[1]; y++) {
      for (let z = lo[2]; z <= hi[2]; z++) {
        const m = blockMatches(bot, x, y, z, r.block);
        if (m === null) return 1;
        if (r.mode === 'none' ? m : !m) bad++;
      }
    }
  }
  return bad;
}

function matchingEntitiesCount(bot: Bot, e: NonNullable<DoneWhen['entity_count']>): number {
  const want = e.type.replace(/^minecraft:/, '');
  const center = new Vec3(e.x, e.y, e.z);
  let count = 0;
  for (const ent of Object.values(bot.entities ?? {})) {
    if (!ent || !ent.position || (ent as any).isValid === false) continue;
    if ((ent.name ?? '').replace(/^minecraft:/, '') !== want) continue;
    if (ent.position.distanceTo(center) <= e.radius) count++;
  }
  return count;
}

/** Checks the done-condition from what the bot can see. Only code decides that a task is finished. */
/** Item counts across the bot's inventory slots. */
function heldCounts(bot: Bot): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of (bot.inventory as any)?.items?.() ?? []) out[it.name] = (out[it.name] ?? 0) + it.count;
  return out;
}

/**
 * When a done-condition names a smelted product, the task mentions its raw material, and the bot still holds some of
 * that material, the job is not finished: a sentence saying so, else null. "Smelt the raw iron that is in the chest"
 * means all of it; the brain once set iron_ingot >= 1, smelted 1 of 3, and the run reported success.
 */
export function unfinishedInputs(task: string, doneWhen: DoneWhen | undefined, held: Record<string, number>): string | null {
  const text = task.toLowerCase();
  for (const item of Object.keys(doneWhen?.inventory ?? {})) {
    const name = item.replace(/^minecraft:/, '');
    for (const way of waysToGet(name)) {
      if (way.kind !== 'smelt') continue;
      for (const input of way.options ?? [way.input]) {
        const words = input.replace(/_/g, ' ');
        if ((held[input] ?? 0) > 0 && text.includes(words)) {
          return `the task is about the ${words}, and ${held[input]} ${input} is still in hand, not yet made into ${name}. Process all of it, and raise done_when to the full amount.`;
        }
      }
    }
  }
  return null;
}

export function isDone(bot: Bot, doneWhen: DoneWhen | undefined, given?: GivenFn, killed?: KilledFn, hasAdvancement?: AdvancementFn): boolean {
  if (!doneWhen) return false;
  const parts: boolean[] = [];
  if (doneWhen.given) {
    const g = doneWhen.given;
    parts.push(Boolean(given) && Object.entries(g.items).every(([item, n]) => given!(g.player, item) >= n));
  }
  if (doneWhen.inventory && Object.keys(doneWhen.inventory).length) {
    const have = inventory(bot);
    parts.push(Object.entries(doneWhen.inventory).every(([item, expr]) => compare(have[item.replace(/^minecraft:/, '')] ?? 0, parseComparison(expr))));
  }
  if (doneWhen.blocks?.length) parts.push(doneWhen.blocks.every((b) => blockMatches(bot, b.x, b.y, b.z, b.block) === true));
  if (doneWhen.region) parts.push(regionMismatches(bot, doneWhen.region) === 0);
  if (doneWhen.entity_count) parts.push(compare(matchingEntitiesCount(bot, doneWhen.entity_count), parseComparison(doneWhen.entity_count.count)));
  if (doneWhen.food_at_least !== undefined) parts.push((bot.food ?? 0) >= doneWhen.food_at_least);
  if (doneWhen.killed) parts.push(Boolean(killed) && Object.entries(doneWhen.killed).every(([mob, n]) => killed!(mob) >= n));
  if (doneWhen.time_of_day !== undefined) parts.push(compare(Number(bot.time?.timeOfDay ?? 0), parseComparison(doneWhen.time_of_day)));
  if (doneWhen.advancement) parts.push(Boolean(hasAdvancement?.(doneWhen.advancement)));
  if (doneWhen.dimension) parts.push(String(bot.game?.dimension ?? '').replace(/^minecraft:/, '') === doneWhen.dimension.replace(/^minecraft:/, ''));
  if (doneWhen.near) {
    const n = doneWhen.near;
    parts.push(bot.entity.position.distanceTo(new Vec3(n.x + 0.5, n.y, n.z + 0.5)) <= n.range + 0.5);
  }
  return parts.length > 0 && parts.every(Boolean);
}

/** How far the bot is from the done-condition: missing items, wrong blocks, and distance. Lower is better. */
function shortfall(bot: Bot, doneWhen: DoneWhen | undefined, given?: GivenFn, killed?: KilledFn, hasAdvancement?: AdvancementFn): number {
  if (!doneWhen) return Number.POSITIVE_INFINITY;
  const have = inventory(bot);
  let missing = 0;
  if (doneWhen.given) for (const [item, n] of Object.entries(doneWhen.given.items)) missing += Math.max(0, n - (given?.(doneWhen.given.player, item) ?? 0));
  for (const b of doneWhen.blocks ?? []) if (blockMatches(bot, b.x, b.y, b.z, b.block) !== true) missing++;
  if (doneWhen.region) missing += regionMismatches(bot, doneWhen.region);
  if (doneWhen.entity_count) {
    const c = parseComparison(doneWhen.entity_count.count);
    const haveEnts = matchingEntitiesCount(bot, doneWhen.entity_count);
    if (c.op === '>=' || c.op === '>' || c.op === '==') missing += Math.max(0, c.value + (c.op === '>' ? 1 : 0) - haveEnts);
  }
  if (doneWhen.food_at_least !== undefined) missing += Math.max(0, doneWhen.food_at_least - (bot.food ?? 0));
  for (const [mob, n] of Object.entries(doneWhen.killed ?? {})) missing += Math.max(0, n - (killed?.(mob) ?? 0));
  if (doneWhen.time_of_day !== undefined && !compare(Number(bot.time?.timeOfDay ?? 0), parseComparison(doneWhen.time_of_day))) missing++;
  if (doneWhen.advancement && !hasAdvancement?.(doneWhen.advancement)) missing++;
  if (doneWhen.dimension && String(bot.game?.dimension ?? '').replace(/^minecraft:/, '') !== doneWhen.dimension.replace(/^minecraft:/, '')) missing++;
  if (doneWhen.near) {
    const n = doneWhen.near;
    missing += Math.max(0, Math.floor(bot.entity.position.distanceTo(new Vec3(n.x + 0.5, n.y, n.z + 0.5)) - n.range));
  }
  for (const [item, expr] of Object.entries(doneWhen.inventory ?? {})) {
    const c = parseComparison(expr);
    const n = have[item.replace(/^minecraft:/, '')] ?? 0;
    if (c.op === '>=' || c.op === '>' || c.op === '==') missing += Math.max(0, c.value + (c.op === '>' ? 1 : 0) - n);
  }
  return missing;
}

const stepKey = (skill: string, args: unknown) => `${skill} ${JSON.stringify(args)}`;

export async function runBrain(o: BrainOptions): Promise<BrainResult> {
  const tally = new HandoverTally(o.bot);
  const kills = new KillTally(o.bot);
  const advs = new AdvancementTally(o.bot);
  try {
    return await runBrainWith(o, tally.given, kills.killed, advs.has);
  } finally {
    advs.dispose();
    kills.dispose();
    tally.dispose();
  }
}

async function runBrainWith(o: BrainOptions, given: GivenFn, killed: KilledFn, hasAdvancement: AdvancementFn): Promise<BrainResult> {
  const callBudget = o.callBudget ?? 12;
  const stallLimit = o.stallLimit ?? 4;
  const knownItems = new Set(Object.keys((o.bot.registry as any).itemsByName));
  const system = systemPrompt(o.registry);
  const record = o.record ?? (() => undefined);

  const state: BriefState = { task: o.task, owner: o.owner, trigger: o.trigger ?? 'This is a new task.', notes: '', lastSteps: [], journal: [], callsUsed: 0, callBudget };
  const result: BrainResult = { outcome: 'done', message: '', calls: 0, inputTokens: 0, outputTokens: 0, llmMs: 0, steps: [], notes: '' };
  // Failed steps by key, with the inventory at the time, so an identical retry with nothing changed is refused.
  const failed = new Map<string, { cause: string; inv: string }>();
  let best = Number.POSITIVE_INFINITY;
  let stalled = 0;
  let leftoverRejections = 0;
  // Whether the last plan changed anything: a step that gained or lost items, changed blocks, or moved the bot.
  // Intermediate work (sticks, a table) does not shrink the goal's shortfall but is still progress.
  let lastPlanProgressed = false;

  const deaths = watchDeaths(o.bot);
  const startedAt = Date.now();
  let lastReviewAt = startedAt;
  let stepsSinceReview = 0;
  /**
   * After a death: wait for the respawn, go back for the drops by code (no LLM call needed to decide that), and
   * tell the LLM what happened so it can carry on with the task from the new situation.
   */
  const afterDeath = async (rec: DeathRecord): Promise<{ trigger: string; records: StepRecord[] }> => {
    o.log(`[brain] the bot died at ${rec.pos.x} ${rec.pos.y} ${rec.pos.z}${rec.cause ? ` (${rec.cause})` : ''}; waiting for the respawn`);
    record({ kind: 'death', pos: rec.pos, cause: rec.cause, items: rec.items });
    const respawned = await deaths.waitForRespawn(20000, o.signal);
    const head = `You died during the plan${rec.cause ? ` ("${rec.cause}")` : ''} at ${rec.pos.x} ${rec.pos.y} ${rec.pos.z}, holding ${describeItems(rec.items)}.`;
    if (!respawned) return { trigger: `${head} The respawn was not seen.`, records: [] };
    const where = rec.respawnAt ? ` You respawned at ${rec.respawnAt.x} ${rec.respawnAt.y} ${rec.respawnAt.z}.` : '';
    const why = whyNotRecoverable(rec, o.bot);
    state.journal.push(`Died at ${rec.pos.x} ${rec.pos.y} ${rec.pos.z}${rec.cause ? ` (${rec.cause})` : ''}.`);
    if (why || o.signal.aborted) return { trigger: `${head}${where} The items were not fetched: ${why ?? 'the task was cancelled'}. Decide how to carry on with the task.`, records: [] };
    o.log('[brain] going back for the dropped items');
    const r = await runSkill(recoverItemsSkill, { bot: o.bot, signal: o.signal, log: o.log }, {});
    o.log(`[brain] recover_items -> ${r.status}: ${r.message}`);
    state.journal.push(`recover_items -> ${r.status}: ${r.message}`);
    const records: StepRecord[] = [{ index: 0, step: { skill: 'recover_items', args: {} }, result: r }];
    return { trigger: `${head}${where} Code went back for the drops: ${r.message} Decide how to carry on with the task.`, records };
  };
  /** A death between plans (while the LLM was thinking) is handled before the next decision. */
  const pendingDeath = (): DeathRecord | null => {
    const rec = deaths.last;
    return rec && !rec.recoveryTried && rec.at >= startedAt ? rec : null;
  };

  const finish = (outcome: BrainResult['outcome'], message: string): BrainResult => {
    Object.assign(result, { outcome, message, doneWhen: state.doneWhen, notes: state.notes });
    o.log(`[brain] ${outcome}: ${message} (${result.calls} LLM calls, ${result.inputTokens}+${result.outputTokens} tokens, ${Math.round(result.llmMs / 1000)} s thinking)`);
    return result;
  };

  for (;;) {
    if (o.signal.aborted) return finish('cancelled', 'The task was cancelled.');
    const missed = pendingDeath();
    if (missed) {
      missed.recoveryTried = true;
      const after = await afterDeath(missed);
      result.steps.push(...after.records);
      state.trigger = after.trigger;
      continue;
    }
    if (isDone(o.bot, state.doneWhen, given, killed, hasAdvancement)) {
      // The done-condition is the LLM's own; the task's raw material still in hand says the job is not finished.
      const left = leftoverRejections < 2 ? unfinishedInputs(o.task, state.doneWhen, heldCounts(o.bot)) : null;
      if (!left) return finish('done', `Done-condition met: ${JSON.stringify(state.doneWhen)}.`);
      leftoverRejections++;
      state.trigger = left;
      state.journal.push(`Not done yet: ${left}`);
      o.log(`[brain] done_when met but not finished: ${left}`);
    }
    if (state.callsUsed >= callBudget) return finish('budget_exhausted', `Used all ${callBudget} decisions without finishing.`);

    // Progress is the shortfall against the done-condition; a decision that does not reduce it counts as a stall.
    const now = shortfall(o.bot, state.doneWhen, given, killed, hasAdvancement);
    if (now < best || lastPlanProgressed) {
      best = Math.min(best, now);
      stalled = 0;
    } else if (state.callsUsed > 0) {
      stalled++;
      if (stalled >= stallLimit) return finish('stalled', `No progress over ${stalled} decisions.`);
    }

    // Ask the LLM, with one repair round for a reply that does not validate.
    let user = userBrief(o.bot, state, o.requirements);
    let parsed: ReturnType<typeof parseDecision> | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let reply;
      try {
        reply = await o.llm.complete(system, user);
      } catch (err) {
        record({ kind: 'llm_error', error: (err as Error).message });
        return finish('llm_error', `The LLM could not be reached: ${(err as Error).message}`);
      }
      state.callsUsed++;
      result.calls++;
      result.inputTokens += reply.inputTokens;
      result.outputTokens += reply.outputTokens;
      result.llmMs += reply.latencyMs;
      parsed = parseDecision(reply.text, o.registry, knownItems);
      record({ kind: 'decision', attempt, trigger: state.trigger, system: state.callsUsed === 1 && attempt === 0 ? system : undefined, user, reply: reply.text, latencyMs: reply.latencyMs, valid: parsed.ok, error: parsed.ok ? undefined : parsed.error });
      o.log(`[brain] decision ${state.callsUsed}${attempt ? ' (repair)' : ''}: ${reply.latencyMs} ms, ${parsed.ok ? 'valid' : `invalid: ${parsed.error}`}`);
      if (parsed.ok) break;
      if (state.callsUsed >= callBudget) break;
      user = `${user}\n\nYOUR LAST REPLY WAS REJECTED: ${parsed.error}\nSend one corrected JSON object.`;
    }
    if (!parsed || !parsed.ok) return finish('llm_error', `No valid decision: ${parsed && !parsed.ok ? parsed.error : 'none'}.`);
    const d = parsed.decision;
    state.notes = formatTaskNotes(d.notes);
    // A plan that only looks (inspect a chest to answer "what's in it?") needs no done_when: run it, then ask for the answer.
    const lookOnly = parsed.plan?.steps.every((s) => o.registry.get(s.skill)?.readOnly === true) ?? false;
    if (lookOnly && !d.standing && !state.doneWhen && (!d.done_when || isDone(o.bot, d.done_when, given, killed, hasAdvancement))) {
      o.log(`[brain] look: ${parsed.plan!.steps.map((s) => stepKey(s.skill, s.args)).join(' -> ')}`);
      const look = await runPlan(parsed.plan!, o.registry, { bot: o.bot, signal: o.signal, log: o.log });
      result.steps.push(...look.steps);
      state.lastSteps = look.steps;
      lastPlanProgressed = false;
      state.trigger = `Your look ${look.outcome === 'completed' ? 'finished' : `stopped: ${look.message}`} (see LAST STEPS). If the task is a question, reply now with "answer"; if it needs action, send steps with a done_when.`;
      continue;
    }
    // A standing order is not run here: the companion keeps the plan and runs it between other tasks.
    if (d.standing && parsed.plan) {
      result.standing = { plan: parsed.plan, everyMinutes: d.standing.every_minutes, when: d.standing.when, untilStopped: planRunsUntilStopped(parsed.plan, o.registry) };
      const how = d.standing.every_minutes ? `every ${d.standing.every_minutes} min` : d.standing.when ? `each ${d.standing.when}` : 'until told to stop, between other tasks';
      return finish('standing', `Standing order (${how}): ${parsed.plan.steps.map((s) => s.skill).join(' -> ')}`);
    }
    // The LLM may tighten its done-condition once it learns more (e.g. how much a chest holds),
    // but a new condition that is already true is refused, so it cannot be used to declare success.
    if (d.done_when && state.doneWhen && JSON.stringify(d.done_when) !== JSON.stringify(state.doneWhen)) {
      if (isDone(o.bot, d.done_when, given, killed, hasAdvancement)) {
        state.journal.push(`Kept done_when ${JSON.stringify(state.doneWhen)}; the proposed ${JSON.stringify(d.done_when)} is already true.`);
      } else {
        state.journal.push(`done_when changed from ${JSON.stringify(state.doneWhen)} to ${JSON.stringify(d.done_when)}.`);
        o.log(`[brain] done_when updated to ${JSON.stringify(d.done_when)}`);
        state.doneWhen = d.done_when;
      }
    }
    if (d.done_when && !state.doneWhen) {
      // A condition that is already true before any step has run cannot tell whether the task was done.
      // Kills and handovers are counted from this task's start, so if they are already met it happened during the task.
      const sinceTaskStart = Object.keys(d.done_when).every((k) => k === 'killed' || k === 'given');
      if (result.steps.length === 0 && !sinceTaskStart && isDone(o.bot, d.done_when, given, killed, hasAdvancement) && !d.answer && !d.give_up && !d.ask_owner) {
        state.trigger = `Your done_when ${JSON.stringify(d.done_when)} is already true now, before anything was done, so it cannot show the task was finished. Describe the end state the owner asked for (for a block, include its state, e.g. "lever[powered=true]").`;
        state.journal.push(`Rejected done_when ${JSON.stringify(d.done_when)}: already true at the start.`);
        o.log(`[brain] rejected done_when that is already true: ${JSON.stringify(d.done_when)}`);
        continue;
      }
      state.doneWhen = d.done_when;
      best = shortfall(o.bot, state.doneWhen, given, killed, hasAdvancement);
      o.log(`[brain] done_when ${JSON.stringify(d.done_when)}`);
    }
    if (d.answer) return finish('answered', d.answer);
    if (d.give_up) return finish('gave_up', d.give_up);
    if (d.ask_owner) return finish('asked_owner', d.ask_owner);
    if (!state.doneWhen) {
      state.trigger = 'You did not set done_when. Set it in this reply (or send "answer" if the task is only a question).';
      continue;
    }
    if (isDone(o.bot, state.doneWhen, given, killed, hasAdvancement)) continue;
    // after_plan is only for a timed duty: without a step that has `minutes`, the plan's end proves nothing.
    if (state.doneWhen.after_plan && !parsed.plan!.steps.some((s) => typeof (s.args as any)?.minutes === 'number')) {
      state.doneWhen = undefined;
      state.trigger = 'done_when after_plan is only for a timed duty (a step with "minutes"). Describe the end state instead.';
      o.log('[brain] rejected after_plan: no timed step');
      continue;
    }

    // Loop-breaker: refuse a first step that already failed with nothing relevant changed.
    const invKey = JSON.stringify(inventory(o.bot));
    const first = parsed.plan!.steps[0];
    const prior = failed.get(stepKey(first.skill, first.args));
    if (prior && prior.inv === invKey) {
      lastPlanProgressed = false;
      const line = `Refused to repeat ${stepKey(first.skill, first.args)}: it already failed (${prior.cause}) and nothing has changed since.`;
      state.journal.push(line);
      state.trigger = line;
      o.log(`[brain] ${line}`);
      continue;
    }

    // Died while the LLM was thinking: the plan was made for a bot that no longer exists. Recover, then ask again.
    if (pendingDeath()) continue;
    o.log(`[brain] plan: ${parsed.plan!.steps.map((s) => stepKey(s.skill, s.args)).join(' -> ')}`);
    // A death stops the plan: what it was doing no longer fits the inventory or the place.
    const planAbort = new AbortController();
    const onOuterAbort = () => planAbort.abort(o.signal.reason);
    o.signal.addEventListener('abort', onOuterAbort, { once: true });
    let diedDuring: DeathRecord | null = null;
    const onDeath = (rec: DeathRecord) => {
      diedDuring = rec;
      planAbort.abort(new Error('the bot died'));
    };
    deaths.on('death', onDeath);
    let run;
    try {
      run = await runPlan(parsed.plan!, o.registry, { bot: o.bot, signal: planAbort.signal, log: o.log });
    } finally {
      deaths.off('death', onDeath);
      o.signal.removeEventListener('abort', onOuterAbort);
    }
    lastPlanProgressed = run.steps.some(
      (r) =>
        r.result.status !== 'failed' &&
        (Object.keys(r.result.inventoryDelta).length > 0 ||
          (r.result.worldDelta?.placed.length ?? 0) + (r.result.worldDelta?.broken.length ?? 0) > 0 ||
          (r.result.distanceMoved ?? 0) > 2)
    );
    result.steps.push(...run.steps);
    state.lastSteps = run.steps;
    for (const r of run.steps) {
      if (r.result.status !== 'done') {
        failed.set(stepKey(r.step.skill, r.step.args), { cause: r.result.cause ?? 'unknown', inv: JSON.stringify(inventory(o.bot)) });
        state.journal.push(`${stepKey(r.step.skill, r.step.args)} -> ${r.result.status} (${r.result.cause}): ${r.result.message}`);
      }
    }
    const died = diedDuring as DeathRecord | null;
    if (died && !o.signal.aborted) {
      died.recoveryTried = true;
      const after = await afterDeath(died);
      if (after.records.length) {
        result.steps.push(...after.records);
        lastPlanProgressed = true;
      }
      state.trigger = after.trigger;
      continue;
    }
    if (run.outcome === 'completed' && state.doneWhen?.after_plan) return finish('done', 'The timed duty ran to its end.');
    stepsSinceReview += run.steps.length;
    const reviewDue = run.outcome === 'completed' && (stepsSinceReview >= 6 || Date.now() - lastReviewAt >= 90_000);
    if (reviewDue) {
      stepsSinceReview = 0;
      lastReviewAt = Date.now();
    }
    state.trigger =
      run.outcome === 'completed'
        ? reviewDue
          ? 'Long stretch finished. Review YOUR NOTES, check DONE WHEN and decide the next milestone.'
          : 'Your plan finished. Check DONE WHEN and decide what is left.'
        : run.outcome === 'invalid'
          ? `Your plan was rejected: ${run.message}`
          : `A step did not finish: ${run.message}`;
  }
}
