import fs from 'fs';
import { ExpectStop, unfinishedReason } from './records.js';
import path from 'path';
import type { Verdict } from '../oracle/session.js';
import { TaskExpectations, validateExpectations } from '../oracle/expect.js';
import { runPlan, PlanRunResult, validatePlan, SkillRegistry } from '../skills/contract.js';
import { buildRegistry } from '../skills/registry.js';
import { runJudged, validateEvents, WorldEvent } from './judged_run.js';

/**
 * Runs a hand-written step plan with a bare bot (no agent loop, no LLM) on a fresh judged world.
 * This is the "body alone" test from ROADMAP.md section 8: it shows whether the skills work, with no
 * decision-making in the way. The verdict comes from the same server-side oracle as task runs.
 */

export interface PlanSpec {
  id: string;
  seed?: string;
  timeoutSec: number;
  /** RCON commands run after the bot joins and before measuring starts (labelled setup, not assistance). */
  setup?: string[];
  plan: unknown;
  expect: TaskExpectations;
  checkpoint?: string;
  properties?: Record<string, string>;
  /** Timed things the world does during the run (see JudgedSpec.events). */
  events?: WorldEvent[];
  /** Restart the bot (as a new process would, memory from disk) after this many steps, then run the rest. */
  restartAfterStep?: number;
  /** A negative test: the plan must stop at this step (1-based), with this cause when given. */
  expectStop?: ExpectStop;
}

export interface PlanRunOutput {
  runId: string;
  runDir: string;
  verdict: Verdict;
  plan: PlanRunResult | null;
}

export function loadPlanFile(filePath: string): PlanSpec {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const spec: PlanSpec = {
    id: raw.id ?? path.basename(filePath, '.json'),
    seed: raw.seed !== undefined ? String(raw.seed) : undefined,
    timeoutSec: raw.timeoutSec ?? 600,
    setup: raw.setup ?? [],
    plan: raw.plan,
    expect: raw.expect ?? {},
    checkpoint: raw.checkpoint,
    properties: raw.properties,
    events: validateEvents(raw.events),
    restartAfterStep: typeof raw.restartAfterStep === 'number' ? raw.restartAfterStep : undefined,
  };
  validateExpectations(spec.expect);
  return spec;
}

export async function runPlanSpec(
  spec: PlanSpec,
  opts: { registry?: SkillRegistry; botName?: string; log?: (l: string) => void; saveCheckpoint?: string; saveMicroCheckpoints?: boolean; fastNight?: boolean } = {}
): Promise<PlanRunOutput> {
  const registry = opts.registry ?? buildRegistry();
  const check = validatePlan(spec.plan, registry);
  if (!check.ok) throw new Error(`Plan ${spec.id} is invalid: ${check.errors.join('; ')}`);

  let planResult: PlanRunResult | null = null;
  const out = await runJudged(
    { kind: 'plan', id: spec.id, seed: spec.seed, timeoutSec: spec.timeoutSec, setup: spec.setup, expect: spec.expect, checkpoint: spec.checkpoint, properties: spec.properties, events: spec.events },
    async ({ bot, signal, log, runDir, restartBot }) => {
      const n = spec.restartAfterStep;
      const whole: any = spec.plan;
      if (n !== undefined && restartBot && n > 0 && n < whole.steps.length) {
        // Run the first n steps, restart the bot as a new process would, then run the rest with the new bot.
        const first = await runPlan({ ...whole, steps: whole.steps.slice(0, n) }, registry, { bot, signal, log });
        if (first.outcome !== 'completed') planResult = first;
        else {
          const nb = await restartBot(`after step ${n}`);
          const rest = await runPlan({ ...whole, steps: whole.steps.slice(n) }, registry, { bot: nb, signal, log });
          planResult = { ...rest, steps: [...first.steps, ...rest.steps.map((s) => ({ ...s, index: s.index + n }))], ...(rest.stoppedAt !== undefined ? { stoppedAt: rest.stoppedAt + n } : {}) };
        }
      } else {
        planResult = await runPlan(spec.plan, registry, { bot, signal, log });
      }
      fs.writeFileSync(path.join(runDir, 'steps.json'), JSON.stringify(planResult, null, 2));
      const p: PlanRunResult = planResult;
      return {
        endReason: `plan ${p.outcome}: ${p.message}`,
        unfinished: unfinishedReason(p, spec.expectStop) ?? undefined,
        summaryMarkdown: [
          '',
          '## Steps',
          '',
          ...p.steps.map(
            (s) =>
              `${s.index + 1}. \`${s.step.skill}\` ${JSON.stringify(s.step.args)}: **${s.result.status}**${s.result.cause ? ` (${s.result.cause})` : ''}, ${s.result.message} [${Math.round(s.result.durationMs / 100) / 10} s, delta ${JSON.stringify(s.result.inventoryDelta)}]`
          ),
        ].join('\n'),
      };
    },
    { botName: opts.botName, log: opts.log, extraFiles: { 'plan.json': spec }, saveCheckpoint: opts.saveCheckpoint, saveMicroCheckpoints: opts.saveMicroCheckpoints, fastNight: opts.fastNight }
  );
  return { ...out, plan: planResult };
}
