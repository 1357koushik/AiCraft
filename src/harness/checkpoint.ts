import fs from 'fs';
import path from 'path';
import type { Verdict } from '../oracle/session.js';

/**
 * Checkpoints: saved worlds a run can start from instead of a fresh one, so a long chain (stronghold, End, dragon)
 * can be tested a stage at a time.
 *
 *   runtime/checkpoints/<name>/<seed>/world/          the world folder, copied after the server stopped
 *   runtime/checkpoints/<name>/<seed>/places.json     the bot's places memory at the end of that run, if any
 *   runtime/checkpoints/<name>/<seed>/manifest.json   what it is and where it came from
 *
 * Two kinds:
 *  - saved: the world at the end of a judged run that PASSed with no assists (`--save-checkpoint <name>`). Anything
 *    else is refused: a checkpoint is a starting point other tests trust.
 *  - prepared: a seeded world with only a scenario's setup commands applied (`npm run checkpoint -- --recipe`). It
 *    proves nothing about the bot; the manifest says so.
 * A scenario names one as `"checkpoint": "end_arrival/{seed}"`; `{seed}` is the run's seed. The loader refuses a
 * folder without a valid manifest. runtime/ is git-ignored.
 */

export const CHECKPOINT_ROOT = path.join('runtime', 'checkpoints');

export interface CheckpointManifest {
  name: string;
  seed: string;
  kind: 'saved' | 'prepared' | 'micro';
  createdAt: string;
  /** saved: the run whose world this is. micro: the run that captured this milestone. */
  sourceRunId?: string;
  /** saved: the verdict status (always PASS). */
  verdict?: string;
  /** prepared: the scenario whose setup built it. */
  recipe?: string;
  /** micro: intermediate milestone identifier (e.g. nether_entered, fortress_found). */
  milestone?: string;
  /** What the bot carried, where it stood, and in which dimension, at the end. */
  inventory?: Record<string, number>;
  dimension?: string;
  position?: [number, number, number];
  advancements?: string[];
}

/** The folder of one checkpoint. */
export function checkpointPath(root: string, name: string, seed: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Checkpoint name must be letters, digits, _ or - (got "${name}")`);
  if (!/^[A-Za-z0-9_-]+$/.test(seed)) throw new Error(`Checkpoint seed must be letters, digits, _ or - (got "${seed}")`);
  return path.join(root, name, seed);
}

/** The folder of an intermediate micro-checkpoint, isolated under `<root>/micro/<name>/<seed>`. */
export function microCheckpointPath(root: string, name: string, seed: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Micro-checkpoint name must be letters, digits, _ or - (got "${name}")`);
  if (!/^[A-Za-z0-9_-]+$/.test(seed)) throw new Error(`Micro-checkpoint seed must be letters, digits, _ or - (got "${seed}")`);
  return path.join(root, 'micro', name, seed);
}

/** Problems with a manifest, or [] when it is valid. */
export function validateManifest(m: unknown): string[] {
  const errs: string[] = [];
  const o = m as Partial<CheckpointManifest> | null;
  if (!o || typeof o !== 'object') return ['manifest is not an object'];
  if (typeof o.name !== 'string' || !o.name) errs.push('name missing');
  if (typeof o.seed !== 'string' || !o.seed) errs.push('seed missing');
  if (o.kind !== 'saved' && o.kind !== 'prepared' && o.kind !== 'micro') errs.push('kind must be "saved", "prepared", or "micro"');
  if (typeof o.createdAt !== 'string' || Number.isNaN(Date.parse(o.createdAt))) errs.push('createdAt missing or not a date');
  if (o.kind === 'saved' && (typeof o.sourceRunId !== 'string' || o.verdict !== 'PASS')) errs.push('a saved checkpoint needs sourceRunId and verdict PASS');
  if (o.kind === 'prepared' && typeof o.recipe !== 'string') errs.push('a prepared checkpoint needs its recipe');
  if (o.kind === 'micro' && (typeof o.sourceRunId !== 'string' || typeof o.milestone !== 'string' || !o.milestone)) errs.push('a micro checkpoint needs sourceRunId and milestone');
  return errs;
}

/** Why a run's world may not become a checkpoint, or null when it may. */
export function refuseToSave(verdict: Pick<Verdict, 'status' | 'assists'>): string | null {
  if (verdict.status !== 'PASS') return `the run ended ${verdict.status}, not PASS`;
  if ((verdict.assists ?? []).length) return `the run had ${verdict.assists.length} assist(s)`;
  return null;
}

/**
 * Resolves a scenario's `checkpoint` value for a run on `seed`: fills in `{seed}`, then a short name
 * ("end_arrival/{seed}") is looked up under `root`. Returns the world folder to copy and the checkpoint folder.
 * Throws when the folder or a valid manifest is missing, so a run never starts from something unknown.
 */
export function resolveCheckpoint(value: string, seed: string | undefined, root = CHECKPOINT_ROOT): { worldDir: string; dir: string; manifest: CheckpointManifest } {
  if (value.includes('{seed}') && !seed) throw new Error(`Checkpoint "${value}" needs a seed, and the run has none.`);
  const filled = value.replace(/\{seed\}/g, seed ?? '');
  let dir: string;
  if (filled.startsWith('micro:')) {
    const rest = filled.slice('micro:'.length);
    dir = path.join(root, 'micro', rest);
  } else {
    dir = path.isAbsolute(filled) || filled.startsWith('.') || filled.includes(path.sep + 'checkpoints') ? filled : path.join(root, filled);
  }
  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`Checkpoint ${dir} has no manifest.json (make it with --save-checkpoint or npm run checkpoint).`);
  let manifest: CheckpointManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (err) {
    throw new Error(`Checkpoint ${dir}: manifest.json is not valid JSON (${(err as Error).message}).`);
  }
  const errs = validateManifest(manifest);
  if (errs.length) throw new Error(`Checkpoint ${dir}: bad manifest: ${errs.join('; ')}.`);
  const worldDir = path.join(dir, 'world');
  if (!fs.existsSync(worldDir)) throw new Error(`Checkpoint ${dir} has no world folder.`);
  return { worldDir, dir, manifest };
}

/** Copies a stopped server's world (and the places memory, if given) into a checkpoint, with its manifest. */
export function writeCheckpoint(o: { root?: string; worldDir: string; placesFile?: string; manifest: CheckpointManifest }): string {
  const errs = validateManifest(o.manifest);
  if (errs.length) throw new Error(`Not saving checkpoint: ${errs.join('; ')}`);
  const dir =
    o.manifest.kind === 'micro'
      ? microCheckpointPath(o.root ?? CHECKPOINT_ROOT, o.manifest.name, o.manifest.seed)
      : checkpointPath(o.root ?? CHECKPOINT_ROOT, o.manifest.name, o.manifest.seed);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(o.worldDir, path.join(dir, 'world'), {
    recursive: true,
    filter: (src) => path.basename(src) !== 'session.lock',
  });
  fs.rmSync(path.join(dir, 'world', 'session.lock'), { force: true });
  if (o.placesFile && fs.existsSync(o.placesFile)) fs.copyFileSync(o.placesFile, path.join(dir, 'places.json'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(o.manifest, null, 2));
  return dir;
}

/** The manifest for a run's world: the end state the judge saw. */
export function manifestFromRun(name: string, seed: string, runId: string, verdict: Verdict): CheckpointManifest {
  const s = verdict.finalSnapshot;
  return {
    name,
    seed,
    kind: 'saved',
    createdAt: new Date().toISOString(),
    sourceRunId: runId,
    verdict: verdict.status,
    inventory: s?.items,
    dimension: s?.dimension,
    position: s?.pos,
  };
}

/** The manifest for a world built from a scenario's setup only. */
export function preparedManifest(name: string, seed: string, recipe: string): CheckpointManifest {
  return { name, seed, kind: 'prepared', createdAt: new Date().toISOString(), recipe };
}
