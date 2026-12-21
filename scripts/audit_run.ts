/**
 * Automated post-run efficiency & anomaly auditor for any `logs/runs/<run>/` folder.
 * Usage: npx tsx scripts/audit_run.ts <run-folder-or-path>
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface StepRow {
  step: string;
  startMs: number;
  endMs: number;
  status: string;
  detail: string;
}

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
}

function latestRunDir(): string {
  const base = resolve('logs/runs');
  const dirs = readdirSync(base)
    .map((n) => join(base, n))
    .filter((p) => statSync(p).isDirectory())
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!dirs.length) throw new Error('No runs found in logs/runs');
  return dirs[0];
}

function main(): void {
  const arg = process.argv[2];
  const dir = arg ? resolve(arg) : latestRunDir();
  const planPath = join(dir, 'plan.log');
  const tlPath = join(dir, 'timeline.ndjson');
  if (!existsSync(planPath)) {
    console.error(`Missing plan.log in ${dir}`);
    process.exit(1);
  }

  const lines = readFileSync(planPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const tsRe = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/;
  const startStepRe = /^\[plan\] step (\S+): (.+)$/;
  const endStepRe = /^\[plan\] step (\S+) -> (\S+)(?: \([^)]*\))?: (.*)$/;

  const open = new Map<string, { startMs: number; detail: string }>();
  const steps: StepRow[] = [];
  const logGaps: string[] = [];
  const findings: string[] = [];

  let prevTs: number | null = null;
  let furnaceCrafts = 0;
  let tableCrafts = 0;
  let bedCrafts = 0;
  let coalNoProgress = 0;
  let noPaths = 0;
  let drownReflex = 0;
  let deaths: string[] = [];

  for (const line of lines) {
    const m = tsRe.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[1]);
    const msg = m[2];
    if (prevTs !== null && ms - prevTs > 180_000) {
      logGaps.push(`${m[1]}: silent gap of ${fmtDur(ms - prevTs)} before "${msg.slice(0, 80)}"`);
    }
    prevTs = ms;

    const sm = startStepRe.exec(msg);
    if (sm && !/ skipped /.test(msg)) {
      open.set(sm[1].split('/')[0], { startMs: ms, detail: sm[2] });
      continue;
    }
    const em = endStepRe.exec(msg);
    if (em) {
      const key = em[1].split('/')[0];
      const st = open.get(key);
      if (st) {
        steps.push({ step: key, startMs: st.startMs, endMs: ms, status: em[2], detail: st.detail });
        open.delete(key);
      }
    }
    if (/1 furnace: craft/.test(msg)) furnaceCrafts++;
    if (/1 crafting_table: craft/.test(msg)) tableCrafts++;
    if (/1 \w+_bed: craft/.test(msg)) bedCrafts++;
    if (/coal_ore: no_progress/.test(msg)) coalNoProgress++;
    if (/no_path/.test(msg)) noPaths++;
    if (/\[reflex\] drowning: took over/.test(msg)) drownReflex++;
    if (/\[death\] respawned/.test(msg)) deaths.push(`${m[1]} ${msg}`);
  }

  console.log(`\n=== Audit: ${dir} ===`);
  if (steps.length) {
    const totalMs = Math.max(1, steps[steps.length - 1].endMs - steps[0].startMs);
    console.log('\nSlowest steps:');
    for (const s of [...steps].sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs)).slice(0, 8)) {
      const dur = s.endMs - s.startMs;
      const pct = ((dur / totalMs) * 100).toFixed(1);
      console.log(`  step ${s.step.padEnd(3)} ${fmtDur(dur).padStart(7)} (${pct.padStart(4)}%) [${s.status}] ${s.detail}`);
    }
  }

  if (furnaceCrafts > 1) findings.push(`Repeated furnace crafting: ${furnaceCrafts}x`);
  if (tableCrafts > 1) findings.push(`Repeated crafting_table crafting: ${tableCrafts}x`);
  if (bedCrafts > 1) findings.push(`Repeated bed crafting: ${bedCrafts}x`);
  if (coalNoProgress > 0) findings.push(`Coal mining hit no_progress: ${coalNoProgress}x (consider charcoal/planks fallback)`);
  if (noPaths >= 10) findings.push(`High pathfinding churn: ${noPaths}x no_path`);
  if (drownReflex >= 4) findings.push(`Extended swimming/water hazard: ${drownReflex}x drowning reflex (check boat crafting)`);
  if (deaths.length) findings.push(`Deaths (${deaths.length}): ${deaths.join(' | ')}`);
  for (const g of logGaps) findings.push(`Log stall: ${g}`);

  // Check timeline.ndjson for stationary stalls, shelter with wool/bed, and sword-held digging clues.
  if (existsSync(tlPath)) {
    const tlLines = readFileSync(tlPath, 'utf8').split(/\r?\n/).filter(Boolean);
    let lastMovePos: [number, number, number] | null = null;
    let lastMoveMs = 0;
    let maxStationaryMs = 0;
    let maxStationaryAt = '';
    let maxStationaryPos = '';
    let woolAtNight = false;
    let swordIdleCount = 0;
    let prevLogTotal = 0;
    let bareHandLogGains = 0;
    let bareHandLogWithCobble = 0;
    let bareHandWithPickaxeUnderground = 0;

    for (const line of tlLines) {
      let ev: any;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.kind !== 'snapshot' || !ev.player?.pos) continue;
      const ms = Date.parse(ev.at);
      const pos: [number, number, number] = ev.player.pos;
      if (!lastMovePos) {
        lastMovePos = pos;
        lastMoveMs = ms;
      } else {
        const d = Math.hypot(pos[0] - lastMovePos[0], pos[1] - lastMovePos[1], pos[2] - lastMovePos[2]);
        if (d >= 0.5) {
          lastMovePos = pos;
          lastMoveMs = ms;
        } else if (ms - lastMoveMs > maxStationaryMs) {
          maxStationaryMs = ms - lastMoveMs;
          maxStationaryAt = ev.at;
          maxStationaryPos = pos.map((n) => n.toFixed(1)).join(',');
        }
      }
      const items = ev.player.items ?? {};
      const hasWool = Object.entries(items).some(([k, v]) => k.endsWith('_wool') && Number(v) >= 3);
      const hasBed = Object.keys(items).some((k) => k.endsWith('_bed'));
      if (
        ev.player.dimension === 'minecraft:overworld' &&
        (hasWool || hasBed) &&
        steps.some((s) => /shelter/.test(s.detail) && s.endMs - s.startMs > 60_000 && ms >= s.startMs && ms <= s.endMs)
      ) {
        woolAtNight = true;
      }
      if (/sword$/.test(ev.player.equipment?.mainhand ?? '') && /_nether$/.test(ev.player.dimension ?? '')) swordIdleCount++;
      const mainhand = ev.player.equipment?.mainhand ?? '';
      const hasAxe = Object.entries(items).some(([k, v]) => k.endsWith('_axe') && Number(v) > 0);
      const hasPickaxe = Object.entries(items).some(([k, v]) => k.endsWith('_pickaxe') && Number(v) > 0);
      const logTotal = Object.entries(items).reduce((a, [k, v]) => a + (k.endsWith('_log') ? Number(v) : 0), 0);
      const cobbleTotal = Number(items.cobblestone ?? 0) + Number(items.cobbled_deepslate ?? 0);
      if (logTotal > prevLogTotal && !hasAxe) {
        bareHandLogGains += logTotal - prevLogTotal;
        if (cobbleTotal >= 3) bareHandLogWithCobble += logTotal - prevLogTotal;
      }
      prevLogTotal = logTotal;
      if (!mainhand && hasPickaxe && ev.player.dimension === 'minecraft:overworld' && pos[1] < 55) {
        bareHandWithPickaxeUnderground++;
      }
    }
    if (maxStationaryMs > 120_000) {
      findings.push(`Longest stationary window: ${fmtDur(maxStationaryMs)} at ${maxStationaryAt} pos=[${maxStationaryPos}]`);
    }
    if (woolAtNight) {
      findings.push(`Sheltered >1m while carrying bed or 3+ wool`);
    }
    if (swordIdleCount > 120) {
      findings.push(`High sword-held Nether snapshots (${swordIdleCount}s) — verify tool switching when digging`);
    }
    if (bareHandLogGains >= 2) {
      findings.push(`Chopped ${bareHandLogGains} log(s) with no axe (${bareHandLogWithCobble} while holding 3+ cobble) — craft stone/wooden axe first`);
    }
    if (bareHandWithPickaxeUnderground > 30) {
      findings.push(`Empty mainhand underground for ${bareHandWithPickaxeUnderground}s while holding a pickaxe`);
    }
  }

  console.log('\nEfficiency & anomaly findings:');
  if (!findings.length) console.log('  (none)');
  else for (const f of findings) console.log(`  - ${f}`);
  console.log('');
}

main();
