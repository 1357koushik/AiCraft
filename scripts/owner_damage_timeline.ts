/**
 * Where and when the owner got hurt in a guard run, from the judge's own records.
 *
 *   npm run analyze:guard -- logs/runs/<runId> [more run folders...]
 *
 * For each drop in the owner's health (from the 1 s server snapshots in timeline.ndjson) it prints the seconds since
 * measuring started, the event wave it falls in (the task file's timed "events"), where the bot was and how far from
 * the owner, and the bot's fight and flee lines around that moment. It also prints the bot's greatest distance from
 * the owner. Nothing here judges a run; it explains one.
 */
import fs from 'fs';
import path from 'path';

export interface Snapshot {
  t: number;
  name: string;
  pos?: [number, number, number];
  health?: number;
}

export interface LogLine {
  t: number;
  text: string;
}

export interface Drop {
  t: number;
  from: number;
  to: number;
  wave: number | null;
  waveAt: number | null;
  botPos?: [number, number, number];
  distance?: number;
  lines: string[];
}

export interface Analysis {
  drops: Drop[];
  totalLost: number;
  wavesHit: number[];
  maxBotDistance: number;
}

const ms = (iso: string) => Date.parse(iso);

/** Snapshots and the t0 mark from timeline.ndjson; times are seconds since t0. */
export function parseTimeline(text: string): { t0: number; snapshots: Snapshot[] } {
  let t0 = NaN;
  const raw: Array<{ at: number; name: string; pos?: [number, number, number]; health?: number }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.kind === 'mark' && e.label === 't0') t0 = ms(e.at);
    else if (e.kind === 'snapshot' && e.player?.online) raw.push({ at: ms(e.at), name: e.player.name, pos: e.player.pos, health: e.player.health });
  }
  if (Number.isNaN(t0)) t0 = raw.length ? raw[0].at : 0;
  return { t0, snapshots: raw.map((s) => ({ t: (s.at - t0) / 1000, name: s.name, pos: s.pos, health: s.health })) };
}

/** brain.log lines that start with an ISO time; times are seconds since t0. */
export function parseLog(text: string, t0: number): LogLine[] {
  const out: LogLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/);
    if (m) out.push({ t: (ms(m[1]) - t0) / 1000, text: m[2] });
  }
  return out;
}

/** Start times of the event waves (events sharing a time are one wave). */
export function waveTimes(events: Array<{ at: number }> | undefined): number[] {
  return [...new Set((events ?? []).map((e) => e.at))].sort((a, b) => a - b);
}

const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The latest snapshot of `name` at or before `t`. */
function at(snaps: Snapshot[], name: string, t: number): Snapshot | undefined {
  let best: Snapshot | undefined;
  for (const s of snaps) if (s.name === name && s.t <= t && (!best || s.t > best.t)) best = s;
  return best;
}

export function analyse(opts: { snapshots: Snapshot[]; log: LogLine[]; waves: number[]; owner: string; bot: string; window?: number }): Analysis {
  const { snapshots, log, waves, owner, bot } = opts;
  const window = opts.window ?? 4;
  const ownerSnaps = snapshots.filter((s) => s.name === owner && typeof s.health === 'number');
  const drops: Drop[] = [];
  for (let i = 1; i < ownerSnaps.length; i++) {
    const prev = ownerSnaps[i - 1].health!;
    const cur = ownerSnaps[i];
    if (cur.health! >= prev) continue;
    const waveIdx = waves.reduce((acc, w, k) => (w <= cur.t ? k : acc), -1);
    const b = at(snapshots, bot, cur.t);
    drops.push({
      t: cur.t,
      from: prev,
      to: cur.health!,
      wave: waveIdx >= 0 ? waveIdx + 1 : null,
      waveAt: waveIdx >= 0 ? waves[waveIdx] : null,
      botPos: b?.pos,
      distance: b?.pos && cur.pos ? dist(b.pos, cur.pos) : undefined,
      lines: log.filter((l) => l.t >= cur.t - window && l.t <= cur.t + 1 && /\[(reflex|guard)\]|fight|flee/.test(l.text)).map((l) => `${l.t.toFixed(1)}s ${l.text}`),
    });
  }
  let maxBotDistance = 0;
  for (const s of snapshots) {
    if (s.name !== bot || !s.pos) continue;
    const o = at(snapshots, owner, s.t);
    if (o?.pos) maxBotDistance = Math.max(maxBotDistance, dist(s.pos, o.pos));
  }
  return {
    drops,
    totalLost: drops.reduce((n, d) => n + (d.from - d.to), 0),
    wavesHit: [...new Set(drops.map((d) => d.wave).filter((w): w is number => w !== null))],
    maxBotDistance,
  };
}

/** Reads a run folder and analyses it. */
export function analyseRun(runDir: string, opts: { owner?: string; bot?: string } = {}): Analysis {
  const timeline = parseTimeline(fs.readFileSync(path.join(runDir, 'timeline.ndjson'), 'utf8'));
  const logFile = ['brain.log', 'plan.log'].map((f) => path.join(runDir, f)).find((f) => fs.existsSync(f));
  const log = logFile ? parseLog(fs.readFileSync(logFile, 'utf8'), timeline.t0) : [];
  const taskFile = ['task.json', 'plan.json', 'companion.json'].map((f) => path.join(runDir, f)).find((f) => fs.existsSync(f));
  const task = taskFile ? JSON.parse(fs.readFileSync(taskFile, 'utf8')) : {};
  return analyse({
    snapshots: timeline.snapshots,
    log,
    waves: waveTimes(task.events),
    owner: opts.owner ?? task.owner?.name ?? 'OwnerPlayer',
    bot: opts.bot ?? 'dragonai',
  });
}

export function format(runDir: string, a: Analysis): string {
  const out = [`${path.basename(runDir)}: owner lost ${a.totalLost.toFixed(1)} hp in ${a.drops.length} drop(s); waves hit: ${a.wavesHit.join(', ') || 'none'}; bot was at most ${a.maxBotDistance.toFixed(1)} blocks from the owner`];
  for (const d of a.drops) {
    const where = d.botPos ? `bot at ${d.botPos.map((n) => n.toFixed(1)).join(' ')}, ${d.distance?.toFixed(1)} blocks away` : 'bot position unknown';
    out.push(`  ${d.t.toFixed(1)} s  ${d.from.toFixed(1)} -> ${d.to.toFixed(1)} hp  wave ${d.wave ?? '-'}${d.waveAt !== null ? ` (from ${d.waveAt} s)` : ''}  ${where}`);
    for (const l of d.lines) out.push(`      ${l}`);
  }
  return out.join('\n');
}

if (require.main === module) {
  const dirs = process.argv.slice(2);
  if (!dirs.length) {
    console.log('Usage: npm run analyze:guard -- logs/runs/<runId> [...]');
    process.exit(2);
  }
  for (const d of dirs) console.log(format(d, analyseRun(d)));
}
