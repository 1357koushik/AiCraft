import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AuditReport } from './audit.js';
import { fmtDur } from './audit.js';

const KEY_ITEMS = new Set([
  'blaze_rod', 'ender_pearl', 'ender_eye', 'obsidian', 'flint_and_steel',
  'diamond', 'diamond_pickaxe', 'iron_pickaxe', 'iron_sword', 'shield',
  'golden_helmet', 'crafting_table', 'furnace', 'oak_boat', 'water_bucket',
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'mushroom_stew',
]);

function isKeyItem(name: string): boolean {
  return KEY_ITEMS.has(name) || /_(bed|log|planks|axe|pickaxe|sword)$/.test(name);
}

interface SnapEntry {
  ms: number;
  at: string;
  dim: string;
  pos: [number, number, number];
  items: Record<string, number>;
}

/** Renders a compact top-down ASCII grid: `.` walked, `#` placed nav block, `S` start, `E` end, `@` start=end. */
export function renderAsciiMiniMap(
  snaps: ReadonlyArray<{ pos: [number, number, number] }>,
  navBlocks: ReadonlyArray<{ pos: [number, number, number] }>,
  maxW = 28,
  maxH = 14,
): string {
  const xs = [...snaps.map((s) => s.pos[0]), ...navBlocks.map((b) => b.pos[0])];
  const zs = [...snaps.map((s) => s.pos[2]), ...navBlocks.map((b) => b.pos[2])];
  if (!xs.length) return '';
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const w = Math.max(5, Math.min(maxW, Math.ceil(spanX) + 1));
  const h = Math.max(5, Math.min(maxH, Math.ceil(spanZ) + 1));
  const grid = Array.from({ length: h }, () => Array.from({ length: w }, () => ' '));
  const toXY = (x: number, z: number): [number, number] => [
    Math.min(w - 1, Math.max(0, Math.round(((x - minX) / spanX) * (w - 1)))),
    Math.min(h - 1, Math.max(0, Math.round(((z - minZ) / spanZ) * (h - 1)))),
  ];
  for (const s of snaps) {
    const [gx, gz] = toXY(s.pos[0], s.pos[2]);
    grid[gz][gx] = '.';
  }
  for (const b of navBlocks) {
    const [gx, gz] = toXY(b.pos[0], b.pos[2]);
    grid[gz][gx] = '#';
  }
  if (snaps.length) {
    const [sx, sz] = toXY(snaps[0].pos[0], snaps[0].pos[2]);
    const [ex, ez] = toXY(snaps[snaps.length - 1].pos[0], snaps[snaps.length - 1].pos[2]);
    if (sx === ex && sz === ez) grid[sz][sx] = '@';
    else {
      grid[sz][sx] = 'S';
      grid[ez][ex] = 'E';
    }
  }
  return [
    `x:[${Math.round(minX)}..${Math.round(maxX)}] z:[${Math.round(minZ)}..${Math.round(maxZ)}] (. walked, # placed, S start, E end)`,
    ...grid.map((row) => row.join('')),
  ].join('\n');
}

/**
 * Generates a compact (~40–60 line) chronological 1-minute replay digest (`replay_summary.md`)
 * so play quality, spatial loops, station conservation, and respawn staging are readable in seconds.
 */
export function generateReplaySummary(inputDir: string, audit: AuditReport): string {
  const dir = resolve(inputDir);
  const planPath = join(dir, 'plan.log');
  const tlPath = join(dir, 'timeline.ndjson');
  const tsRe = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/;

  const snaps: SnapEntry[] = [];
  const navBlocks: Array<{ ms: number; pos: [number, number, number] }> = [];
  const biomesByMinute = new Map<number, string>();
  const logEvents: Array<{ ms: number; msg: string }> = [];

  let runStartMs = Infinity;
  let runEndMs = -Infinity;

  if (existsSync(planPath)) {
    for (const line of readFileSync(planPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const m = tsRe.exec(line);
      if (!m) continue;
      const ms = Date.parse(m[1]);
      if (!Number.isFinite(ms)) continue;
      runStartMs = Math.min(runStartMs, ms);
      runEndMs = Math.max(runEndMs, ms);
      logEvents.push({ ms, msg: m[2] });
    }
  }

  if (existsSync(tlPath)) {
    for (const line of readFileSync(tlPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const ms = Date.parse(ev.at);
      if (!Number.isFinite(ms)) continue;
      runStartMs = Math.min(runStartMs, ms);
      runEndMs = Math.max(runEndMs, ms);
      if (ev.kind === 'snapshot' && Array.isArray(ev.player?.pos)) {
        snaps.push({
          ms,
          at: ev.at,
          dim: String(ev.player.dimension ?? '?').replace(/^minecraft:/, ''),
          pos: ev.player.pos as [number, number, number],
          items: (ev.player.items ?? {}) as Record<string, number>,
        });
      } else if (ev.kind === 'explore_metrics' && typeof ev.target === 'string') {
        logEvents.push({ ms, msg: `[explore_metrics] ${ev.target} reach=${ev.reach}m rate=${ev.reachDeltaPerMin}m/m chasmSkips=${ev.chasmRejections}` });
      } else if (ev.kind === 'respawn_set') {
        logEvents.push({ ms, msg: `[respawn_set] ${ev.bed ?? 'bed'} (${ev.context ?? 'set'})` });
      } else if (ev.kind === 'station_recovered') {
        logEvents.push({ ms, msg: `[station] recovered ${ev.station}` });
      } else if (ev.kind === 'station_recovery_missed') {
        logEvents.push({ ms, msg: `[station] recovery_missed ${ev.station}` });
      } else if (ev.kind === 'place_nav_block' && Array.isArray(ev.pos)) {
        navBlocks.push({ ms, pos: ev.pos as [number, number, number] });
      }
    }
  }

  if (!Number.isFinite(runStartMs) || runEndMs < runStartMs) {
    return `# Replay Summary\n\nNo timestamped events found in \`${dir}\`.\n`;
  }

  for (const ev of logEvents) {
    const minIdx = Math.floor((ev.ms - runStartMs) / 60_000);
    const bm = /warped_forest|crimson_forest|basalt_deltas|soul_sand_valley|nether_wastes|plains|forest|taiga|desert|ocean|savanna|jungle|swamp|mountains/i.exec(ev.msg);
    if (bm && !biomesByMinute.has(minIdx)) biomesByMinute.set(minIdx, bm[0].toLowerCase());
  }

  const totalMin = Math.max(1, Math.floor((runEndMs - runStartMs) / 60_000) + 1);
  // Keep digest compact (~40–60 lines max) by widening bucket size only on very long runs.
  const bucketMins = totalMin <= 30 ? 1 : Math.ceil(totalMin / 30);

  const lines: string[] = [
    `# Replay Summary`,
    '',
    `- Run: \`${dir}\``,
    `- Code: \`${audit.commit ?? 'unknown'}\` (dirty: ${audit.dirty === undefined ? 'unknown' : audit.dirty ? 'yes' : 'no'})`,
    `- Duration: ${fmtDur(runEndMs - runStartMs)} · Efficiency gate: **${audit.efficiencyPassed ? 'PASS' : 'FAIL'}**`,
    '',
    '## Tactical Survival Rubric',
    '',
    `- Respawn staged before Nether (when carrying bed): **${audit.metrics.tactical.respawnCheckStatus}**`,
    `- Station conservation (unrecovered drops): **${audit.metrics.unrecoveredStationDrops === 0 ? 'PASS' : `FAIL (${audit.metrics.unrecoveredStationDrops})`}**`,
    `- Spatial loops detected: **${audit.metrics.spatialLoops.length === 0 ? 'PASS' : `FAIL (${audit.metrics.spatialLoops.length})`}**`,
    `- Construction waste / multi-dir bridge: **${audit.metrics.constructionWaste?.wastedConstruction || audit.metrics.constructionWaste?.multiDirBridge || audit.metrics.constructionWaste?.unnecessaryBridging ? 'FAIL' : 'PASS'}**`,
    `- Boat-less long water swims (>90s): **${audit.metrics.maxWaterSwimMs > 90_000 && audit.metrics.maxWaterSwimHadBoatOrWood ? `FAIL (${fmtDur(audit.metrics.maxWaterSwimMs)})` : 'PASS'}**`,
    '',
    `## Timeline (${bucketMins}-min chapters)`,
    '',
    '| Window | Dim / Biome | Walk / Net | Step / Events | Key Delta |',
    '| --- | --- | --- | --- | --- |',
  ];

  for (let b = 0; b < totalMin; b += bucketMins) {
    const startMs = runStartMs + b * 60_000;
    const endMs = startMs + bucketMins * 60_000;
    const label = bucketMins === 1 ? `m${String(b).padStart(2, '0')}` : `m${String(b).padStart(2, '0')}-${String(Math.min(totalMin - 1, b + bucketMins - 1)).padStart(2, '0')}`;

    const bSnaps = snaps.filter((s) => s.ms >= startMs && s.ms < endMs);
    const dim = bSnaps.length ? [...new Set(bSnaps.map((s) => s.dim))].join('→') : '?';
    const biome = biomesByMinute.get(b) ?? '';
    const dimCol = biome ? `${dim} (${biome})` : dim;

    let walked = 0;
    let net = 0;
    let posRange = '';
    if (bSnaps.length >= 1) {
      let minX = bSnaps[0].pos[0], maxX = bSnaps[0].pos[0];
      let minZ = bSnaps[0].pos[2], maxZ = bSnaps[0].pos[2];
      for (let i = 1; i < bSnaps.length; i++) {
        walked += Math.hypot(bSnaps[i].pos[0] - bSnaps[i - 1].pos[0], bSnaps[i].pos[2] - bSnaps[i - 1].pos[2]);
        minX = Math.min(minX, bSnaps[i].pos[0]);
        maxX = Math.max(maxX, bSnaps[i].pos[0]);
        minZ = Math.min(minZ, bSnaps[i].pos[2]);
        maxZ = Math.max(maxZ, bSnaps[i].pos[2]);
      }
      net = Math.hypot(bSnaps[bSnaps.length - 1].pos[0] - bSnaps[0].pos[0], bSnaps[bSnaps.length - 1].pos[2] - bSnaps[0].pos[2]);
      posRange = ` [${Math.round(minX)}..${Math.round(maxX)},${Math.round(minZ)}..${Math.round(maxZ)}]`;
    }
    const moveCol = bSnaps.length ? `${Math.round(walked)}m / ${Math.round(net)}m${posRange}` : '-';

    const evs = logEvents.filter((e) => e.ms >= startMs && e.ms < endMs);
    const tags: string[] = [];
    for (const s of audit.steps) {
      if (s.startMs < endMs && s.endMs >= startMs) {
        const short = s.detail.replace(/\s+/g, ' ').slice(0, 26);
        if (!tags.includes(short)) tags.push(short);
      }
    }
    const deaths = evs.filter((e) => /\[death\] respawned/.test(e.msg)).length;
    const placed = evs.filter((e) => /\bplaced (?:crafting_table|furnace|smoker|blast_furnace|\w+_bed)\b/.test(e.msg)).length;
    const rec = evs.filter((e) => /\[station\] recovered\b/.test(e.msg)).length;
    const missed = evs.filter((e) => /\[station\] recovery_missed\b/.test(e.msg)).length;
    const respawns = evs.filter((e) => /respawn_set|respawn point set/i.test(e.msg)).length;
    if (placed) tags.push(`+${placed}st`);
    if (rec) tags.push(`rec:${rec}`);
    if (missed) tags.push(`MISS:${missed}`);
    if (respawns) tags.push(`spawn:${respawns}`);
    if (deaths) tags.push(`DEATH:${deaths}`);

    const deltas: string[] = [];
    if (bSnaps.length >= 2) {
      const firstI = bSnaps[0].items;
      const lastI = bSnaps[bSnaps.length - 1].items;
      const keys = new Set([...Object.keys(firstI), ...Object.keys(lastI)]);
      for (const k of keys) {
        if (!isKeyItem(k)) continue;
        const d = Number(lastI[k] ?? 0) - Number(firstI[k] ?? 0);
        if (d !== 0) deltas.push(`${k}${d > 0 ? '+' : ''}${d}`);
      }
    }
    const evCol = tags.slice(0, 4).join('; ').replace(/\|/g, '/') || '-';
    const deltaCol = deltas.slice(0, 4).join(', ') || '-';
    lines.push(`| ${label} | ${dimCol} | ${moveCol} | ${evCol} | ${deltaCol} |`);
  }

  const flaggedForMap =
    audit.metrics.spatialLoops.length > 0 ||
    Boolean(audit.metrics.constructionWaste?.wastedConstruction || audit.metrics.constructionWaste?.multiDirBridge || audit.metrics.constructionWaste?.unnecessaryBridging) ||
    audit.metrics.exploreMetrics.some((e) => e.distanceTraveled >= 80 && e.efficiency < 0.25) ||
    existsSync(join(dir, 'watchdog_dump.json'));
  if (flaggedForMap && snaps.length >= 2) {
    const mapSnaps = audit.metrics.spatialLoops.length > 0
      ? snaps.filter((s) => s.dim === audit.metrics.spatialLoops[0].dim.replace(/^minecraft:/, ''))
      : snaps;
    const ascii = renderAsciiMiniMap(mapSnaps.length ? mapSnaps : snaps, navBlocks);
    if (ascii) {
      lines.push('', '## Flagged Episode Mini-Map', '', '```text', ascii, '```');
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function writeReplaySummary(runDir: string, audit: AuditReport): string {
  const mdPath = join(runDir, 'replay_summary.md');
  writeFileSync(mdPath, generateReplaySummary(runDir, audit));
  return mdPath;
}
