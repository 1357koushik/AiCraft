import fs from 'node:fs';
import path from 'node:path';
import type { RconClient } from '../oracle/rcon.js';
import type { PlayerSnapshot } from '../oracle/probe.js';
import { CHECKPOINT_ROOT, CheckpointManifest, writeCheckpoint } from './checkpoint.js';

/**
 * Intermediate mid-stage micro-checkpoints for fast 2–5 minute debugging loops.
 *
 * Stored under `runtime/checkpoints/micro/<milestone>/<seed>/` with `kind: 'micro'`
 * so they NEVER overwrite or masquerade as the 7 main acceptance checkpoints in `docs/DRAGON_PLAN.md`.
 * Resume via `--from-checkpoint micro:<milestone>/{seed}`.
 */

export const MICRO_MILESTONES = [
  'nether_entered',
  'fortress_found',
  'spawner_reached',
  'rods_collected',
  'enderman_biome_found',
] as const;

export type MicroMilestone = (typeof MICRO_MILESTONES)[number];

export interface MilestoneDetectionInput {
  snapshot: PlayerSnapshot | null;
  logLines: readonly string[];
  alreadySaved?: ReadonlySet<MicroMilestone>;
}

/** Pure detector returning newly reached intermediate milestones in logical progression order. */
export function detectMicroMilestones(input: MilestoneDetectionInput): MicroMilestone[] {
  const seen = input.alreadySaved ?? new Set<MicroMilestone>();
  const reached: MicroMilestone[] = [];
  const snap = input.snapshot;
  const dim = String(snap?.dimension ?? '');
  const items = snap?.items ?? {};
  const add = (m: MicroMilestone) => {
    if (!seen.has(m) && !reached.includes(m)) reached.push(m);
  };

  if (dim.includes('the_nether')) {
    add('nether_entered');
  }
  if ((items.blaze_rod ?? 0) >= 8) {
    add('rods_collected');
  }

  for (const line of input.logLines) {
    if (/Found nether_fortress at|\[plan\] step \d+ -> done: Found nether_fortress/i.test(line)) {
      add('fortress_found');
    }
    if (/at the spawner|fell back \d+ blocks from the spawner|sheltered by the spawner|found spawner/i.test(line)) {
      add('spawner_reached');
    }
    if (/warped_forest|Found warped_forest|hunting enderman in warped/i.test(line)) {
      add('enderman_biome_found');
    }
  }
  return reached;
}

export function microManifest(
  milestone: MicroMilestone,
  seed: string,
  sourceRunId: string,
  snapshot: PlayerSnapshot | null,
): CheckpointManifest {
  return {
    name: milestone,
    seed,
    kind: 'micro',
    milestone,
    sourceRunId,
    createdAt: new Date().toISOString(),
    inventory: snapshot?.items,
    dimension: snapshot?.dimension,
    position: snapshot?.pos,
  };
}

/**
 * Captures a consistent snapshot of a live server world using Minecraft's official
 * `save-off` -> `save-all flush` -> copy -> `save-on` sequence.
 */
export async function saveLiveMicroCheckpoint(opts: {
  rcon: Pick<RconClient, 'command'>;
  worldDir: string;
  placesFile?: string;
  milestone: MicroMilestone;
  seed: string;
  sourceRunId: string;
  snapshot: PlayerSnapshot | null;
  root?: string;
}): Promise<string> {
  await opts.rcon.command('save-off');
  try {
    await opts.rcon.command('save-all flush');
    // Wait briefly for region files to settle on disk before copying.
    await new Promise((r) => setTimeout(r, 250));
    const manifest = microManifest(opts.milestone, opts.seed, opts.sourceRunId, opts.snapshot);
    return writeCheckpoint({
      root: opts.root ?? CHECKPOINT_ROOT,
      worldDir: opts.worldDir,
      placesFile: opts.placesFile,
      manifest,
    });
  } finally {
    await opts.rcon.command('save-on').catch(() => undefined);
  }
}

/** Tracks live milestones during a judged run and saves each micro-checkpoint once. */
export class MicroCheckpointRecorder {
  private readonly saved = new Set<MicroMilestone>();
  private readonly failed = new Set<MicroMilestone>();
  private readonly logBuffer: string[] = [];
  private saving = false;

  constructor(
    private readonly opts: {
      seed: string;
      runId: string;
      worldDir: string;
      placesFile?: string;
      rcon: Pick<RconClient, 'command'>;
      log: (line: string) => void;
      root?: string;
    },
  ) {}

  get savedMilestones(): MicroMilestone[] {
    return [...this.saved];
  }

  onLogLine(line: string): void {
    this.logBuffer.push(line);
    if (this.logBuffer.length > 200) this.logBuffer.shift();
  }

  async check(snapshot: PlayerSnapshot | null): Promise<MicroMilestone[]> {
    if (this.saving) return [];
    const skip = new Set<MicroMilestone>([...this.saved, ...this.failed]);
    const due = detectMicroMilestones({
      snapshot,
      logLines: this.logBuffer,
      alreadySaved: skip,
    });
    if (!due.length) return [];
    this.saving = true;
    const savedNow: MicroMilestone[] = [];
    try {
      for (const milestone of due) {
        try {
          const dir = await saveLiveMicroCheckpoint({
            rcon: this.opts.rcon,
            worldDir: this.opts.worldDir,
            placesFile: this.opts.placesFile,
            milestone,
            seed: this.opts.seed,
            sourceRunId: this.opts.runId,
            snapshot,
            root: this.opts.root,
          });
          this.saved.add(milestone);
          savedNow.push(milestone);
          this.opts.log(`[micro-checkpoint] saved ${milestone} -> ${dir}`);
        } catch (err) {
          this.failed.add(milestone);
          this.opts.log(`[micro-checkpoint] failed saving ${milestone} (skipping further retries): ${(err as Error).message}`);
        }
      }
    } finally {
      this.saving = false;
    }
    return savedNow;
  }
}

export function listMicroCheckpoints(root = CHECKPOINT_ROOT): Array<{ milestone: string; seed: string; dir: string }> {
  const base = path.join(root, 'micro');
  if (!fs.existsSync(base)) return [];
  const out: Array<{ milestone: string; seed: string; dir: string }> = [];
  for (const milestone of fs.readdirSync(base)) {
    const mDir = path.join(base, milestone);
    if (!fs.statSync(mDir).isDirectory()) continue;
    for (const seed of fs.readdirSync(mDir)) {
      const sDir = path.join(mDir, seed);
      if (!fs.statSync(sDir).isDirectory()) continue;
      if (fs.existsSync(path.join(sDir, 'manifest.json'))) {
        out.push({ milestone, seed, dir: sDir });
      }
    }
  }
  return out;
}
