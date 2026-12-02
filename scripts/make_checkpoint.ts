/**
 * Makes checkpoints (saved worlds a scenario can start from; see src/harness/checkpoint.ts).
 *
 *   npm run checkpoint -- --recipe scenarios/plans/blaze_arena.json --name blaze_arena --seeds 20261109,7,42
 *       A prepared world per seed: a fresh seeded server, the scenario's setup commands only, saved and stopped.
 *   npm run checkpoint -- --from logs/runs/plan_20261202_150000_phase8_end_portal --name end_arrival
 *       The world an earlier run ended in, if that run PASSed with no assists and its world is still on disk.
 *   npm run checkpoint -- --list
 *
 * The runners save one directly after a passing run with --save-checkpoint <name>.
 */
import fs from 'fs';
import path from 'path';
import { CHECKPOINT_ROOT, manifestFromRun, preparedManifest, refuseToSave, validateManifest, writeCheckpoint } from '../src/harness/checkpoint.js';
import { HarnessServer } from '../src/harness/server.js';

function usage(): never {
  console.log('Usage: npm run checkpoint -- (--recipe <scenario.json> --name <name> [--seeds a,b] | --from <runDir> --name <name> | --list)');
  process.exit(2);
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '_');
}

async function fromRecipe(recipe: string, name: string, seeds: string[]): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(recipe, 'utf8'));
  const setup: string[] = raw.setup ?? [];
  for (const seed of seeds.length ? seeds : [String(raw.seed ?? '')].filter(Boolean)) {
    const server = new HarnessServer({ players: ['dragonai'] });
    await server.claim((l) => console.log(l));
    server.ensureInstance();
    const world = { name: `prep_${name}_${seed}_${stamp()}`, seed, properties: raw.properties };
    server.prepareWorld(world);
    console.log(`[checkpoint] ${name}/${seed}: starting a seeded server for ${recipe}`);
    const running = await server.start(world);
    try {
      for (const cmd of setup) {
        // Commands aimed at the bot or the owner need them online; a prepared world has neither, so those are skipped.
        if (/\b(dragonai|OwnerPlayer)\b/.test(cmd)) {
          console.log(`[checkpoint]   skip (needs a player): ${cmd}`);
          continue;
        }
        const out = await running.rcon.command(cmd);
        console.log(`[checkpoint]   ${cmd} -> ${out.trim()}`);
      }
      await running.rcon.command('save-all flush');
    } finally {
      await running.stop();
    }
    const dir = writeCheckpoint({ worldDir: running.worldDir, manifest: preparedManifest(name, seed, recipe) });
    console.log(`[checkpoint] prepared ${dir}`);
  }
}

function fromRun(runDir: string, name: string): void {
  const verdict = JSON.parse(fs.readFileSync(path.join(runDir, 'verdict.json'), 'utf8'));
  const why = refuseToSave(verdict);
  if (why) {
    console.error(`[checkpoint] refused: ${why}.`);
    process.exit(1);
  }
  const runId = path.basename(runDir);
  const seed = String(verdict.seed ?? '');
  if (!seed || seed === 'random') {
    console.error('[checkpoint] refused: the run has no recorded seed.');
    process.exit(1);
  }
  const worldDir = ['runtime/server', 'runtime/server-1', 'runtime/server-2', 'runtime/server-3'].map((d) => path.join(d, runId)).find((d) => fs.existsSync(path.join(d, 'level.dat')));
  if (!worldDir) {
    console.error(`[checkpoint] refused: the world of ${runId} is no longer on disk.`);
    process.exit(1);
  }
  const dir = writeCheckpoint({ worldDir, placesFile: path.join(runDir, 'places.json'), manifest: manifestFromRun(name, seed, runId, verdict) });
  console.log(`[checkpoint] saved ${dir}`);
}

function list(): void {
  if (!fs.existsSync(CHECKPOINT_ROOT)) return console.log('[checkpoint] none yet');
  for (const name of fs.readdirSync(CHECKPOINT_ROOT)) {
    for (const seed of fs.readdirSync(path.join(CHECKPOINT_ROOT, name))) {
      const file = path.join(CHECKPOINT_ROOT, name, seed, 'manifest.json');
      let line = 'no manifest';
      try {
        const m = JSON.parse(fs.readFileSync(file, 'utf8'));
        const errs = validateManifest(m);
        line = errs.length ? `bad manifest: ${errs.join('; ')}` : `${m.kind}${m.sourceRunId ? ` from ${m.sourceRunId}` : ''}${m.recipe ? ` from ${m.recipe}` : ''}, ${m.createdAt}`;
      } catch {
        // reported as no manifest
      }
      console.log(`${name}/${seed}: ${line}`);
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const val = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--list')) return list();
  const name = val('--name');
  if (!name) usage();
  const recipe = val('--recipe');
  const from = val('--from');
  if (recipe) return fromRecipe(recipe, name, (val('--seeds') ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  if (from) return fromRun(from, name);
  usage();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(`[checkpoint] ${(err as Error).message}`);
    process.exit(1);
  },
);
