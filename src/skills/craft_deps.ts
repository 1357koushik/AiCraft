import type { SkillContext, SkillOutcome } from './contract.js';
import { runSkill } from './contract.js';
import { craftSkill } from './craft.js';
import { bagCounts } from './store.js';

export interface CraftWithDepsOptions {
  /** Tag for log lines (e.g. 'boat' or 'shelter'). */
  label: string;
  /** Target item to craft (e.g. 'oak_boat', 'white_bed'). */
  target: string;
  /** Number of target items to craft. Defaults to 1. */
  count?: number;
  /** Plank item or '#planks' to craft before the target (and before crafting_table when needed). */
  plankItem: string;
  /** Minimum matching planks needed for the target recipe (e.g. 5 for boat, 3 for bed). */
  minPlanks: number;
  /** Returns current count of usable planks for the target recipe. */
  havePlanks: (counts: Record<string, number>) => number;
  /** Returns true if a crafting_table is already held or nearby. */
  hasTable: () => boolean;
  /** Optional plank count helper for crafting_table (defaults to max single plank stack). */
  haveTablePlanks?: (counts: Record<string, number>) => number;
  /** Optional skill runner injection for unit/contract testing. */
  execCraft?: (ctx: SkillContext, args: { item: string; count: number }) => Promise<SkillOutcome>;
  /** Optional inventory counter injection for unit/contract testing. */
  getCounts?: () => Record<string, number>;
}

export interface CraftWithDepsResult {
  ok: boolean;
  steps: Array<{ item: string; count: number; status: SkillOutcome['status']; message: string }>;
  finalOutcome: SkillOutcome;
}

function defaultMaxSamePlankCount(counts: Record<string, number>): number {
  let max = 0;
  for (const [k, n] of Object.entries(counts)) {
    if (k.endsWith('_planks') && n > max) max = n;
  }
  return max;
}

/**
 * Shared dependency path for table-crafted items like boats and beds:
 * `logs -> planks -> crafting_table -> planks -> target`.
 * Never swallows craft errors silently: every non-done sub-step is logged via `ctx.log` and recorded in `steps`.
 */
export async function craftWithTableDeps(
  ctx: SkillContext,
  opts: CraftWithDepsOptions,
): Promise<CraftWithDepsResult> {
  const execCraft = opts.execCraft ?? ((c, args) => runSkill(craftSkill, c, args));
  const getCounts = opts.getCounts ?? (() => bagCounts(ctx.bot));
  const haveTablePlanks = opts.haveTablePlanks ?? defaultMaxSamePlankCount;
  const count = opts.count ?? 1;
  const steps: CraftWithDepsResult['steps'] = [];

  const runSub = async (subLabel: string, item: string, qty: number): Promise<SkillOutcome> => {
    const r = await execCraft(ctx, { item, count: qty });
    steps.push({ item, count: qty, status: r.status, message: r.message });
    if (r.status !== 'done') {
      ctx.log(`[${opts.label}] ${subLabel} failed (${r.status}): ${r.message}`);
    }
    return r;
  };

  if (!opts.hasTable() && !ctx.signal.aborted) {
    const counts = getCounts();
    if (haveTablePlanks(counts) < 4) {
      await runSub(`planks for ${opts.label} table`, opts.plankItem === '#planks' ? '#planks' : opts.plankItem, 4);
    }
    if (!ctx.signal.aborted) {
      await runSub(`crafting_table for ${opts.label}`, 'crafting_table', 1);
    }
  }

  const have = getCounts();
  const curPlanks = opts.havePlanks(have);
  if (!ctx.signal.aborted && curPlanks < opts.minPlanks) {
    await runSub(`${opts.plankItem} for ${opts.target}`, opts.plankItem, opts.minPlanks - curPlanks);
  }

  if (ctx.signal.aborted) {
    return {
      ok: false,
      steps,
      finalOutcome: { status: 'interrupted', cause: 'interrupted', message: `Cancelled before crafting ${opts.target}.`, evidence: [] },
    };
  }

  const finalOutcome = await runSub(opts.target, opts.target, count);
  return { ok: finalOutcome.status === 'done', steps, finalOutcome };
}
