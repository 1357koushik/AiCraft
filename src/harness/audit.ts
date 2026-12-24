import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findSpatialLoops, SpatialLoopResult, TrajectorySample } from './spatial_loop.js';
import { ConstructionWasteResult, evaluateConstructionWaste, NavBlockEvent, TacticEvent } from './construction_waste.js';

export interface AuditStepRow {
  step: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  pct: number;
  status: string;
  detail: string;
}

export interface StepBlowup {
  step: string;
  detail: string;
  durationMs: number;
  budgetMs: number;
}

export interface ExploreProgressMetric {
  step: string;
  detail: string;
  durationMs: number;
  startPos: [number, number, number];
  endPos: [number, number, number];
  netDisplacement: number;
  distanceTraveled: number;
  reportedWalked: number;
  efficiency: number;
}

export interface GateFailure {
  rule: string;
  value: number | string;
  threshold: string;
  message: string;
}

export interface TacticalAuditSummary {
  respawnCheckStatus: 'PASS' | 'WARN' | 'N/A';
  respawnSetCount: number;
  hadBedBeforeNether: boolean;
}

export interface AuditMetrics {
  furnaceCrafts: number;
  tableCrafts: number;
  bedCrafts: number;
  coalNoProgress: number;
  noPaths: number;
  drownReflex: number;
  drownBurstMax: number;
  reflexThrashCount: number;
  reflexThrashTop: string;
  reflexCycleThrashCount: number;
  reflexCycleThrashTop: string;
  postLedgeFalls: number;
  deaths: number;
  maxStationaryMs: number;
  maxStationaryAt: string;
  maxStationaryPos: string;
  maxWaterSwimMs: number;
  maxWaterSwimAt: string;
  maxWaterSwimPos: string;
  maxWaterSwimHadBoatOrWood: boolean;
  woolAtNight: boolean;
  swordIdleNether: number;
  swordIdleOverworld: number;
  wrongToolOverworld: number;
  wrongToolNether: number;
  wrongToolLogGains: number;
  bareHandLogGains: number;
  bareHandLogWithCobble: number;
  bareHandWithPickaxeUnderground: number;
  bareHandWithPickaxeNether: number;
  smeltCycles: number;
  microSmeltCycles: number;
  placedStations: number;
  recoveredStations: number;
  unrecoveredStations: number;
  unrecoveredStationDrops: number;
  spatialLoops: SpatialLoopResult[];
  constructionWaste: ConstructionWasteResult;
  navBlockCount: number;
  tacticEventCount: number;
  tactical: TacticalAuditSummary;
  nightWaitMs: number;
  nightWaitCount: number;
  stepBlowups: StepBlowup[];
  lowHuntYields: Array<{ step: string; item: string; gained: number; durationMs: number }>;
  exploreMetrics: ExploreProgressMetric[];
  logGaps: string[];
}

export interface AuditReport {
  runDir: string;
  generatedAt: string;
  commit?: string;
  dirty?: boolean;
  steps: AuditStepRow[];
  metrics: AuditMetrics;
  findings: string[];
  gateFailures: GateFailure[];
  efficiencyPassed: boolean;
}

export interface AuditOptions {
  /** Override step-time budgets if needed. */
  overworldPrepBudgetMs?: number;
  shelterBudgetMs?: number;
  waterSwimLimitMs?: number;
  stationaryLimitMs?: number;
  logStallLimitMs?: number;
  noPathLimit?: number;
}

export const DEFAULT_AUDIT_OPTIONS: Required<AuditOptions> = {
  overworldPrepBudgetMs: 240_000, // 4 min
  shelterBudgetMs: 120_000, // 2 min
  waterSwimLimitMs: 90_000, // 90 s
  stationaryLimitMs: 120_000, // 2 min
  logStallLimitMs: 180_000, // 3 min
  noPathLimit: 10,
};

export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
}

function hasBoatOrBoatWood(items: Record<string, number>): boolean {
  if (Object.entries(items).some(([k, v]) => /_(boat|raft)$/.test(k) && Number(v) > 0)) return true;
  const planks = Object.entries(items).reduce((sum, [k, v]) => sum + (k.endsWith('_planks') && !/^(crimson|warped)_/.test(k) ? Number(v) : 0), 0);
  if (planks >= 5) return true;
  const logs = Object.entries(items).reduce((sum, [k, v]) => sum + (/_log$/.test(k) && !/^(crimson|warped)_/.test(k) ? Number(v) : 0), 0);
  return logs >= 2;
}

function isPrepStepDetail(detail: string): boolean {
  if (/^obtain\s/.test(detail)) {
    return /"(food|cooked_|bread|oak_log|spruce_log|birch_log|jungle_log|acacia_log|dark_oak_log|mangrove_log|cherry_log|logs|wood|planks|stick|crafting_table|furnace|wooden_|stone_|coal|shield|boat|bed)/i.test(detail);
  }
  return /^chop_tree\b/.test(detail);
}

interface SnapshotSample {
  ms: number;
  at: string;
  pos: [number, number, number];
  dim: string;
  mainhand: string;
  items: Record<string, number>;
  air?: number;
  inWater?: boolean;
}

export function auditRunDir(inputDir: string, options: AuditOptions = {}): AuditReport {
  const opts = { ...DEFAULT_AUDIT_OPTIONS, ...options };
  const dir = resolve(inputDir);
  const planPath = join(dir, 'plan.log');
  const tlPath = join(dir, 'timeline.ndjson');
  const stepsJsonPath = join(dir, 'steps.json');
  if (!existsSync(planPath)) {
    throw new Error(`Missing plan.log in ${dir}`);
  }

  const lines = readFileSync(planPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const tsRe = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/;
  const versionRe = /^\[version\]\s+commit=(\S+)\s+dirty=(\S+)/;
  const startStepRe = /^\[plan\] step (\S+): (.+)$/;
  const endStepRe = /^\[plan\] step (\S+) -> (\S+)(?: \([^)]*\))?: (.*)$/;

  const open = new Map<string, { startMs: number; detail: string; dim?: string }>();
  const rawSteps: Array<{ step: string; startMs: number; endMs: number; status: string; detail: string; endMsg: string }> = [];
  const logGaps: string[] = [];
  const findings: string[] = [];

  let commit: string | undefined;
  let dirty: boolean | undefined;
  let prevTs: number | null = null;
  let furnaceCrafts = 0;
  let tableCrafts = 0;
  let bedCrafts = 0;
  let coalNoProgress = 0;
  let noPaths = 0;
  let drownReflex = 0;
  const drownTimes: number[] = [];
  let drownBurstMax = 0;
  const reflexMsgTimes = new Map<string, number[]>();
  let reflexThrashCount = 0;
  let reflexThrashTop = '';
  const reflexTakeoverTimes = new Map<string, number[]>();
  let reflexCycleThrashCount = 0;
  let reflexCycleThrashTop = '';
  const deaths: string[] = [];
  const ledgeEventTimes: number[] = [];
  const fallDeathTimes: Array<{ ms: number; msg: string }> = [];

  let smeltCycles = 0;
  let microSmeltCycles = 0;
  const smeltingWindows: Array<{ startMs: number; endMs: number }> = [];
  const shelterWindows: Array<{ startMs: number; endMs: number }> = [];
  let activeNestedShelterStartMs: number | null = null;
  let activeSmeltIdx: number | null = null;
  let placedStationsLog = 0;
  let recoveredStationsLog = 0;
  let recoveryMissedLog = 0;
  let respawnSetCount = 0;
  const stationBreaksToVerify: Array<{ ms: number; blockName: string; kind: 'bed' | 'station' }> = [];

  // Water swim intervals detected from plan.log when snapshot lacks air/inWater.
  let waterLogWindowStartMs: number | null = null;
  let waterLogWindowLastMs: number | null = null;
  let waterLogWindowAt = '';
  const waterLogWindows: Array<{ startMs: number; endMs: number; at: string }> = [];
  const closeWaterLogWindow = () => {
    if (waterLogWindowStartMs !== null && waterLogWindowLastMs !== null && waterLogWindowLastMs > waterLogWindowStartMs) {
      waterLogWindows.push({ startMs: waterLogWindowStartMs, endMs: waterLogWindowLastMs, at: waterLogWindowAt });
    }
    waterLogWindowStartMs = null;
    waterLogWindowLastMs = null;
    waterLogWindowAt = '';
  };

  for (const line of lines) {
    const m = tsRe.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[1]);
    const msg = m[2];
    const vm = versionRe.exec(msg);
    if (vm) {
      commit = vm[1] === 'unknown' ? undefined : vm[1];
      dirty = vm[2] === 'true' ? true : vm[2] === 'false' ? false : undefined;
    }
    if (prevTs !== null && ms - prevTs > opts.logStallLimitMs && !/^\[setup\] checkpoint start:/.test(msg) && !/^\[harness\] (?:waiting for a free server slot|using server slot)/.test(msg) && !/^\[shelter\] wait_done\b/.test(msg)) {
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
        rawSteps.push({ step: key, startMs: st.startMs, endMs: ms, status: em[2], detail: st.detail, endMsg: em[3] });
        if (/^shelter\b.*"until":"morning"/.test(st.detail)) {
          shelterWindows.push({ startMs: st.startMs, endMs: ms });
        }
        open.delete(key);
      }
      if (activeNestedShelterStartMs !== null) {
        shelterWindows.push({ startMs: activeNestedShelterStartMs, endMs: ms });
        activeNestedShelterStartMs = null;
      }
    }
    if (/^\[shelter\] waiting_for_morning\b/.test(msg)) {
      activeNestedShelterStartMs = ms;
    } else if (/^\[shelter\] wait_done\b/.test(msg) && activeNestedShelterStartMs !== null) {
      shelterWindows.push({ startMs: activeNestedShelterStartMs, endMs: ms });
      activeNestedShelterStartMs = null;
    }

    if (/1 furnace: craft/.test(msg)) furnaceCrafts++;
    if (/1 crafting_table: craft/.test(msg)) tableCrafts++;
    if (/1 \w+_bed: craft/.test(msg)) bedCrafts++;
    if (/coal_ore: no_progress/.test(msg)) coalNoProgress++;
    if (/no_path/.test(msg)) noPaths++;
    if (/\[reflex\] drowning: took over/.test(msg)) {
      drownReflex++;
      drownTimes.push(ms);
      while (drownTimes.length && ms - drownTimes[0] > 120_000) drownTimes.shift();
      if (drownTimes.length > drownBurstMax) drownBurstMax = drownTimes.length;
      if (waterLogWindowStartMs === null) {
        waterLogWindowStartMs = ms;
        waterLogWindowAt = m[1];
      }
      waterLogWindowLastMs = ms;
    } else if (/\[explore_for\] swam\/stepped off by hand in water/.test(msg)) {
      if (waterLogWindowStartMs === null) {
        waterLogWindowStartMs = ms;
        waterLogWindowAt = m[1];
      }
      waterLogWindowLastMs = ms;
    } else if (/\[boat\] (?:boarded|rode|crossed)|\[explore_for\] arrived|\[plan\] step \S+ ->/.test(msg)) {
      closeWaterLogWindow();
  if (activeNestedShelterStartMs !== null && prevTs !== null) {
    shelterWindows.push({ startMs: activeNestedShelterStartMs, endMs: prevTs });
    activeNestedShelterStartMs = null;
  }
    } else if (waterLogWindowLastMs !== null && ms - waterLogWindowLastMs > 45_000) {
      closeWaterLogWindow();
  if (activeNestedShelterStartMs !== null && prevTs !== null) {
    shelterWindows.push({ startMs: activeNestedShelterStartMs, endMs: prevTs });
    activeNestedShelterStartMs = null;
  }
    }

    const reflexMatch = /^\[reflex\] ([^:]+): (.+)$/.exec(msg);
    if (reflexMatch && reflexMatch[2] === 'took over') {
      const rName = reflexMatch[1];
      const arr = reflexTakeoverTimes.get(rName) ?? [];
      arr.push(ms);
      while (arr.length && ms - arr[0] > 15_000) arr.shift();
      reflexTakeoverTimes.set(rName, arr);
      if (arr.length > reflexCycleThrashCount) {
        reflexCycleThrashCount = arr.length;
        reflexCycleThrashTop = rName;
      }
    } else if (reflexMatch && !/^(?:took over|released|state )/.test(reflexMatch[2])) {
      // Bucket positional coordinates in `ledge` and `breath` step-away logs by 10m cells so
      // forward travel along a ridge/bridge isn't conflated with thrashing at the same spot.
      const isPositionalStep = reflexMatch[1] === 'ledge' || (reflexMatch[1] === 'breath' && /stepping away to /.test(reflexMatch[2]));
      const normDetail = isPositionalStep
        ? reflexMatch[2].replace(/-?\d+(?:\.\d+)?/g, (n) => String(Math.round(Number(n) / 10))).replace(/\s+/g, ' ').trim()
        : reflexMatch[2].replace(/-?\d+(?:\.\d+)?/g, '#').replace(/\s+/g, ' ').trim();
      const sig = `${reflexMatch[1]}: ${normDetail}`;
      const arr = reflexMsgTimes.get(sig) ?? [];
      arr.push(ms);
      while (arr.length && ms - arr[0] > 60_000) arr.shift();
      reflexMsgTimes.set(sig, arr);
      if (arr.length > reflexThrashCount) {
        reflexThrashCount = arr.length;
        reflexThrashTop = sig;
      }
    }

    if (/^\[reflex\] ledge:/.test(msg)) ledgeEventTimes.push(ms);
    if (/\[death\] respawned/.test(msg)) {
      deaths.push(`${m[1]} ${msg}`);
      if (/fell from a high place/i.test(msg)) fallDeathTimes.push({ ms, msg });
    }

    const smeltMatch = /use_station \{"station":"(?:furnace|smoker|blast_furnace)".*?"count":(\d+)/.exec(msg);
    if (smeltMatch) {
      smeltCycles++;
      const count = Number(smeltMatch[1]);
      if (count <= 2) microSmeltCycles++;
      // Minecraft Java smelts 1 item per 10s; allow 11s/item + 15s station/fuel buffer.
      const endEstimate = ms + Math.max(25_000, count * 11_000 + 15_000);
      if (activeSmeltIdx !== null && ms <= smeltingWindows[activeSmeltIdx].endMs + 10_000) {
        smeltingWindows[activeSmeltIdx].endMs = Math.max(smeltingWindows[activeSmeltIdx].endMs, endEstimate);
      } else {
        activeSmeltIdx = smeltingWindows.push({ startMs: ms - 2_000, endMs: endEstimate }) - 1;
      }
    } else if (/^\[plan\] step \S+ ->|^\[station\] recovered (?:furnace|smoker|blast_furnace)\b/.test(msg) && activeSmeltIdx !== null) {
      smeltingWindows[activeSmeltIdx].endMs = Math.min(smeltingWindows[activeSmeltIdx].endMs, ms + 5_000);
      activeSmeltIdx = null;
    }
    if (/\bplaced (?:crafting_table|furnace|smoker|blast_furnace|\w+_bed) at\b/.test(msg)) placedStationsLog++;
    if (/\[station\] recovered\b/.test(msg) || /\brecovered (?:crafting_table|furnace|smoker|blast_furnace|\w+_bed): in the bag\b/.test(msg)) {
      recoveredStationsLog++;
    }
    const missedMatch = /\[station\] recovery_missed (\S+)/.exec(msg) ?? /\brecovered (crafting_table|furnace|smoker|blast_furnace|\w+_bed): not picked up\b/.exec(msg);
    if (missedMatch) {
      recoveryMissedLog++;
      const name = missedMatch[1];
      stationBreaksToVerify.push({ ms, blockName: name, kind: /_bed$/.test(name) ? 'bed' : 'station' });
    }
    if (/respawn point set|spawn point set/i.test(msg)) respawnSetCount++;
  }
  closeWaterLogWindow();
  if (activeNestedShelterStartMs !== null && prevTs !== null) {
    shelterWindows.push({ startMs: activeNestedShelterStartMs, endMs: prevTs });
    activeNestedShelterStartMs = null;
  }

  const totalMs = rawSteps.length ? Math.max(1, rawSteps[rawSteps.length - 1].endMs - rawSteps[0].startMs) : 1;
  const steps: AuditStepRow[] = rawSteps.map((s) => {
    const durationMs = Math.max(0, s.endMs - s.startMs);
    return {
      step: s.step,
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs,
      pct: Number(((durationMs / totalMs) * 100).toFixed(1)),
      status: s.status,
      detail: s.detail,
    };
  });

  // Check steps.json for worldDelta station counts, commit fallback, and reported walked distances.
  let placedStationsJson = 0;
  let recoveredStationsJson = 0;
  const reportedWalkByStep = new Map<string, number>();
  if (existsSync(stepsJsonPath)) {
    try {
      const sj = JSON.parse(readFileSync(stepsJsonPath, 'utf8'));
      for (const rec of sj.steps ?? []) {
        const key = String((rec.index ?? 0) + 1);
        const wd = rec.result?.worldDelta;
        if (wd) {
          for (const p of wd.placed ?? []) {
            if (/^(crafting_table|furnace|smoker|blast_furnace|\w+_bed)$/.test(p.block ?? '')) placedStationsJson++;
          }
          for (const b of wd.broken ?? []) {
            if (/^(crafting_table|furnace|smoker|blast_furnace|\w+_bed)$/.test(b.block ?? '')) recoveredStationsJson++;
          }
        }
        for (const evLine of rec.result?.evidence ?? []) {
          const wm = /^walked (\d+) blocks/.exec(String(evLine));
          if (wm) reportedWalkByStep.set(key, Math.max(reportedWalkByStep.get(key) ?? 0, Number(wm[1])));
        }
      }
    } catch {
      // ignore malformed steps.json
    }
  }

  const placedStations = Math.max(placedStationsLog, placedStationsJson);
  const recoveredStations = Math.max(recoveredStationsLog, recoveredStationsJson);
  const unrecoveredStations = Math.max(0, placedStations - recoveredStations);

  // Timeline parsing
  const snapshots: SnapshotSample[] = [];
  let maxStationaryMs = 0;
  let maxStationaryAt = '';
  let maxStationaryPos = '';
  let maxWaterSwimMs = 0;
  let maxWaterSwimAt = '';
  let maxWaterSwimPos = '';
  let maxWaterSwimHadBoatOrWood = false;
  let woolAtNight = false;
  let swordIdleNether = 0;
  let swordIdleOverworld = 0;
  let wrongToolOverworld = 0;
  let wrongToolNether = 0;
  let wrongToolLogGains = 0;
  let bareHandLogGains = 0;
  let bareHandLogWithCobble = 0;
  let bareHandWithPickaxeUnderground = 0;
  let bareHandWithPickaxeNether = 0;
  let brokenPickaxeAt: string | null = null;
  let recoveryMissedTimeline = 0;
  let hadBedBeforeNether = false;
  let enteredNether = false;
  const trajectorySamples: TrajectorySample[] = [];
  const navBlocks: NavBlockEvent[] = [];
  const tacticEvents: TacticEvent[] = [];

  if (existsSync(tlPath)) {
    const tlLines = readFileSync(tlPath, 'utf8').split(/\r?\n/).filter(Boolean);
    let lastMovePos: [number, number, number] | null = null;
    let lastMoveMs = 0;
    let waterStartMs: number | null = null;
    let waterStartAt = '';
    let waterStartPos = '';
    let waterHadBoatOrWood = false;
    let prevItems: Record<string, number> | null = null;

    for (const line of tlLines) {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.kind === 'verdict' && !commit && typeof ev.verdict?.commit === 'string') {
        commit = ev.verdict.commit;
        dirty = typeof ev.verdict?.dirty === 'boolean' ? ev.verdict.dirty : dirty;
      }
      if (ev.kind === 'station_recovery_missed') {
        recoveryMissedTimeline++;
      } else if (ev.kind === 'respawn_set') {
        respawnSetCount++;
      } else if (ev.kind === 'place_nav_block' && Array.isArray(ev.pos)) {
        const pms = Date.parse(ev.at);
        if (Number.isFinite(pms)) {
          navBlocks.push({
            ms: pms,
            at: ev.at,
            pos: ev.pos as [number, number, number],
            block: String(ev.block ?? ''),
            reason: String(ev.reason ?? ''),
            dropBelow: Number(ev.dropBelow ?? 0),
            hazardBelow: ev.hazardBelow === 'lava' || ev.hazardBelow === 'water' || ev.hazardBelow === 'magma' ? ev.hazardBelow : null,
            ...(typeof ev.skill === 'string' ? { skill: ev.skill } : {}),
          });
        }
      } else if (ev.kind === 'tactic_event') {
        const tms = Date.parse(ev.at);
        if (Number.isFinite(tms)) {
          tacticEvents.push({
            ms: tms,
            at: ev.at,
            from: String(ev.from ?? ''),
            to: String(ev.to ?? ''),
            reason: String(ev.reason ?? ''),
            ...(Array.isArray(ev.pos) ? { pos: ev.pos as [number, number, number] } : {}),
          });
        }
      }
      if (ev.kind !== 'snapshot' || !ev.player?.pos) continue;
      const ms = Date.parse(ev.at);
      if (!Number.isFinite(ms)) continue;
      const pos: [number, number, number] = ev.player.pos;
      const dim = String(ev.player.dimension ?? '');
      const mainhand = String(ev.player.equipment?.mainhand ?? '');
      const items: Record<string, number> = ev.player.items ?? {};
      const air = typeof ev.player.air === 'number' ? ev.player.air : undefined;
      const inWater = typeof ev.player.inWater === 'boolean' ? ev.player.inWater : undefined;
      snapshots.push({ ms, at: ev.at, pos, dim, mainhand, items, air, inWater });
      trajectorySamples.push({ ms, pos, dim, items });
      if (dim.includes('overworld') && Object.entries(items).some(([k, v]) => k.endsWith('_bed') && Number(v) > 0)) {
        hadBedBeforeNether = true;
      }
      if (dim.includes('the_nether') && prevItems !== null && !enteredNether) {
        enteredNether = true;
      }

      const inSmeltingWindow = smeltingWindows.some((w) => ms >= w.startMs && ms <= w.endMs);
      const inShelterWindow = shelterWindows.some((w) => ms >= w.startMs && ms <= w.endMs);
      if (!lastMovePos) {
        lastMovePos = pos;
        lastMoveMs = ms;
      } else if (inSmeltingWindow || inShelterWindow) {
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

      // Boat-less water swim detection from server-side snapshots when air/inWater is available.
      const submerged = inWater === true || (air !== undefined && air < 300);
      const boatWood = hasBoatOrBoatWood(items);
      if (submerged) {
        if (waterStartMs === null) {
          waterStartMs = ms;
          waterStartAt = ev.at;
          waterStartPos = pos.map((n) => n.toFixed(1)).join(',');
          waterHadBoatOrWood = boatWood;
        } else if (boatWood) {
          waterHadBoatOrWood = true;
        }
        const dur = ms - waterStartMs;
        if (dur > maxWaterSwimMs) {
          maxWaterSwimMs = dur;
          maxWaterSwimAt = waterStartAt;
          maxWaterSwimPos = waterStartPos;
          maxWaterSwimHadBoatOrWood = waterHadBoatOrWood;
        }
      } else {
        waterStartMs = null;
      }

      const hasWool = Object.entries(items).some(([k, v]) => k.endsWith('_wool') && Number(v) >= 3);
      const hasBed = Object.keys(items).some((k) => k.endsWith('_bed'));
      if (
        dim === 'minecraft:overworld' &&
        (hasWool || hasBed) &&
        steps.some((s) => /shelter/.test(s.detail) && s.durationMs > 60_000 && ms >= s.startMs && ms <= s.endMs)
      ) {
        woolAtNight = true;
      }

      const hasAxe = Object.entries(items).some(([k, v]) => k.endsWith('_axe') && Number(v) > 0);
      const hasPickaxe = Object.entries(items).some(([k, v]) => k.endsWith('_pickaxe') && Number(v) > 0);
      if (prevItems !== null && !hasPickaxe && !brokenPickaxeAt && Object.entries(prevItems).some(([k, v]) => k.endsWith('_pickaxe') && Number(v) > 0)) {
        brokenPickaxeAt = `${ev.at} [${pos.map((n) => n.toFixed(1)).join(',')}]`;
      }
      const inCombatOrHunt = steps.some((s) => /(hunt|fight_dragon)/.test(s.detail) && ms >= s.startMs && ms <= s.endMs);
      const isOverworld = dim.includes('overworld');
      const isNether = dim.includes('nether');

      if (/sword$/.test(mainhand) && isNether) swordIdleNether++;
      if (/sword$/.test(mainhand) && isOverworld && !inCombatOrHunt) swordIdleOverworld++;

      // Compare item deltas only after the first snapshot so items carried in from a checkpoint aren't counted as mined/chopped.
      if (prevItems !== null) {
        // Gained logs without an axe held (or without owning any axe).
        const prevLogTotal = Object.entries(prevItems).reduce((a, [k, v]) => a + (k.endsWith('_log') ? Number(v) : 0), 0);
        const logTotal = Object.entries(items).reduce((a, [k, v]) => a + (k.endsWith('_log') ? Number(v) : 0), 0);
        const cobbleTotal = Number(items.cobblestone ?? 0) + Number(items.cobbled_deepslate ?? 0);
        if (logTotal > prevLogTotal) {
          const gained = logTotal - prevLogTotal;
          if (!hasAxe) {
            bareHandLogGains += gained;
            if (cobbleTotal >= 3) bareHandLogWithCobble += gained;
          } else if (!mainhand.endsWith('_axe')) {
            wrongToolLogGains += gained;
            if (isOverworld) wrongToolOverworld += gained;
            if (isNether) wrongToolNether += gained;
          }
        }

        // Gained stone/ore/netherrack while holding neither pickaxe nor shovel (wrong tool while owning pickaxe).
        const pickBlocks = ['cobblestone', 'cobbled_deepslate', 'stone', 'deepslate', 'netherrack', 'blackstone', 'basalt', 'raw_iron', 'coal', 'raw_gold', 'raw_copper', 'diamond', 'obsidian'];
        if (hasPickaxe && !mainhand.endsWith('_pickaxe')) {
          let gainedMineable = 0;
          for (const k of pickBlocks) {
            const delta = Number(items[k] ?? 0) - Number(prevItems[k] ?? 0);
            // Ignore bulk pickups / drop-junk re-pickups (e.g. +38/+48 cobblestone in a single snapshot).
            if (delta > 0 && delta <= 8) gainedMineable += delta;
          }
          if (gainedMineable > 0) {
            if (isOverworld) wrongToolOverworld += gainedMineable;
            if (isNether) wrongToolNether += gainedMineable;
          }
        }
      }

      if (!mainhand && hasPickaxe && isOverworld && pos[1] < 55) {
        bareHandWithPickaxeUnderground++;
      }
      if (!mainhand && hasPickaxe && isNether) {
        bareHandWithPickaxeNether++;
      }

      prevItems = items;
    }

    // Fallback: evaluate plan.log water swim windows against nearest timeline snapshot.
    for (const w of waterLogWindows) {
      const dur = w.endMs - w.startMs;
      if (dur > maxWaterSwimMs) {
        const snap = snapshots.find((s) => s.ms >= w.startMs && s.ms <= w.endMs) ?? snapshots.find((s) => Math.abs(s.ms - w.startMs) < 10_000);
        maxWaterSwimMs = dur;
        maxWaterSwimAt = w.at;
        maxWaterSwimPos = snap ? snap.pos.map((n) => n.toFixed(1)).join(',') : '';
        maxWaterSwimHadBoatOrWood = snap ? hasBoatOrBoatWood(snap.items) : false;
      }
    }
  }

  // Spatial-loop detection (rolling 150s–180s window, excluding combat/sleep/smelting steps)
  const isExcludedAt = (ms: number) =>
    steps.some((s) => /(shelter|sleep|use_station|hunt|fight_dragon)/.test(s.detail) && ms >= s.startMs && ms <= s.endMs);
  const didStepCompleteBetween = (a: number, b: number) => steps.some((s) => s.endMs > a && s.endMs <= b);
  const spatialLoops = findSpatialLoops(trajectorySamples, {}, isExcludedAt, didStepCompleteBetween);
  const constructionWaste = evaluateConstructionWaste(navBlocks);

  // Verify any logged unrecovered station break against timeline.ndjson (+1 inventory gain within 15s)
  let unrecoveredFromTimeline = 0;
  for (const br of stationBreaksToVerify) {
    const beforeSnap = [...snapshots].reverse().find((s) => s.ms <= br.ms);
    const windowAfter = snapshots.filter((s) => s.ms >= br.ms && s.ms <= br.ms + 15_000);
    const countOf = (items: Record<string, number>) =>
      br.kind === 'bed'
        ? Object.entries(items).reduce((sum, [k, v]) => sum + (/_bed$/.test(k) ? Number(v) : 0), 0)
        : Number(items[br.blockName] ?? 0);
    const beforeN = beforeSnap ? countOf(beforeSnap.items) : 0;
    const gained = windowAfter.some((s) => countOf(s.items) >= beforeN + 1);
    if (!gained) unrecoveredFromTimeline++;
  }
  const unrecoveredStationDrops = Math.max(recoveryMissedLog, recoveryMissedTimeline, unrecoveredFromTimeline);

  const respawnCheckStatus: TacticalAuditSummary['respawnCheckStatus'] =
    !enteredNether || !hadBedBeforeNether ? 'N/A' : respawnSetCount > 0 ? 'PASS' : 'WARN';
  const tactical: TacticalAuditSummary = {
    respawnCheckStatus,
    respawnSetCount,
    hadBedBeforeNether,
  };

  // Detect wasted real-time night waits in sealed shelters without sleeping.
  let nightWaitMs = 0;
  let nightWaitCount = 0;
  for (const s of steps) {
    if (/^shelter\b.*"until":"morning"/.test(s.detail) && s.durationMs > 90_000) {
      nightWaitCount++;
      nightWaitMs += s.durationMs;
    }
  }
  if (nightWaitCount > 0) {
    findings.push(`Night wait waste: waited ${fmtDur(nightWaitMs)} across ${nightWaitCount} shelter until-morning step(s) (>90s each) — use a bed or --fast-night for dev loops`);
  }

  // Per-step time blowups
  const stepBlowups: StepBlowup[] = [];
  for (const s of steps) {
    if (isPrepStepDetail(s.detail) && s.durationMs > opts.overworldPrepBudgetMs) {
      const snap = snapshots.find((sn) => sn.ms >= s.startMs && sn.ms <= s.endMs);
      if (!snap || snap.dim.includes('overworld')) {
        stepBlowups.push({ step: s.step, detail: s.detail, durationMs: s.durationMs, budgetMs: opts.overworldPrepBudgetMs });
      }
    }
  }

  // Exploration net progress vs distance traveled
  const exploreMetrics: ExploreProgressMetric[] = [];
  for (const s of steps) {
    if (!/^explore_for\b/.test(s.detail)) continue;
    const windowSnaps = snapshots.filter((sn) => sn.ms >= s.startMs && sn.ms <= s.endMs);
    if (windowSnaps.length < 2) continue;
    const startSnap = windowSnaps[0];
    const endSnap = windowSnaps[windowSnaps.length - 1];
    if (startSnap.dim !== endSnap.dim) continue;
    let distanceTraveled = 0;
    for (let i = 1; i < windowSnaps.length; i++) {
      const a = windowSnaps[i - 1];
      const b = windowSnaps[i];
      if (a.dim !== b.dim) continue;
      distanceTraveled += Math.hypot(b.pos[0] - a.pos[0], b.pos[2] - a.pos[2]);
    }
    const netDisplacement = Math.hypot(endSnap.pos[0] - startSnap.pos[0], endSnap.pos[2] - startSnap.pos[2]);
    const reportedWalked = reportedWalkByStep.get(s.step) ?? 0;
    const totalDist = Math.max(distanceTraveled, reportedWalked);
    const efficiency = totalDist > 0 ? Number((netDisplacement / totalDist).toFixed(3)) : 1;
    exploreMetrics.push({
      step: s.step,
      detail: s.detail,
      durationMs: s.durationMs,
      startPos: startSnap.pos,
      endPos: endSnap.pos,
      netDisplacement: Number(netDisplacement.toFixed(1)),
      distanceTraveled: Number(totalDist.toFixed(1)),
      reportedWalked,
      efficiency,
    });
  }

  // Detect Nether fall deaths that happen within 30s of a ledge stop or high-drop bridge placement.
  const highDropBridgeTimes = navBlocks.filter((b) => b.dropBelow >= 4).map((b) => b.ms);
  const allLedgeTriggers = [...ledgeEventTimes, ...highDropBridgeTimes];
  const postLedgeFalls = fallDeathTimes.filter((fd) => allLedgeTriggers.some((t) => fd.ms >= t && fd.ms - t <= 30_000)).length;

  // Premature exploration exit: stopped with not_found_nearby far below maxDistance and before wall-clock cap.
  const prematureExplores: Array<{ step: string; reach: number; limit: number; durationMs: number }> = [];
  for (const s of rawSteps) {
    if (!/^explore_for\b/.test(s.detail) || s.status !== 'failed') continue;
    const pm = /up to about (\d+) blocks from the start \(limit (\d+)\)/.exec(s.endMsg);
    if (!pm) continue;
    const reach = Number(pm[1]);
    const limit = Number(pm[2]);
    const durationMs = Math.max(0, s.endMs - s.startMs);
    if (limit > 0 && reach < limit * 0.35 && durationMs < 780_000) {
      prematureExplores.push({ step: s.step, reach, limit, durationMs });
    }
  }

  // Low hunt/drop yield detector: catches multi-minute Enderman/blaze loops that roam without converting kills.
  const lowHuntYields: Array<{ step: string; item: string; gained: number; durationMs: number }> = [];
  for (const s of steps) {
    if (s.durationMs < 480_000) continue; // >= 8m
    const hm = /"item":"(ender_pearl|blaze_rod)"/.exec(s.detail);
    if (!hm) continue;
    const item = hm[1];
    const windowSnaps = snapshots.filter((sn) => sn.ms >= s.startMs && sn.ms <= s.endMs);
    if (windowSnaps.length < 2) continue;
    const startCount = Number(windowSnaps[0].items[item] ?? 0);
    let maxCount = startCount;
    for (const sn of windowSnaps) {
      const c = Number(sn.items[item] ?? 0);
      if (c > maxCount) maxCount = c;
    }
    const gained = Math.max(0, maxCount - startCount);
    if (gained <= 2) {
      lowHuntYields.push({ step: s.step, item, gained, durationMs: s.durationMs });
    }
  }

  // Findings (original checks + new blind-spot checks)
  if (furnaceCrafts > 1) findings.push(`Repeated furnace crafting: ${furnaceCrafts}x`);
  if (tableCrafts > 1) findings.push(`Repeated crafting_table crafting: ${tableCrafts}x`);
  if (bedCrafts > 1) findings.push(`Repeated bed crafting: ${bedCrafts}x`);
  if (coalNoProgress > 0) findings.push(`Coal mining hit no_progress: ${coalNoProgress}x (consider charcoal/planks fallback)`);
  if (noPaths >= opts.noPathLimit) findings.push(`High pathfinding churn: ${noPaths}x no_path`);
  if (drownReflex >= 4) findings.push(`Extended swimming/water hazard: ${drownReflex}x drowning reflex (check boat crafting)`);
  if (drownBurstMax >= 4) findings.push(`Repeated drowning reflex burst: ${drownBurstMax}x within 120s`);
  if (reflexThrashCount >= 6) findings.push(`Reflex thrashing detected: ${reflexThrashCount}x within 60s for "${reflexThrashTop}"`);
  if (reflexCycleThrashCount >= 8) findings.push(`Reflex cycle thrashing detected: "${reflexCycleThrashTop}" took over ${reflexCycleThrashCount}x within 15s`);
  if (postLedgeFalls > 0) {
    findings.push(`Post-ledge fall death(s): ${postLedgeFalls}x fell from a high place within 30s of a ledge stop or high-drop bridge`);
  }
  if (deaths.length) findings.push(`Deaths (${deaths.length}): ${deaths.join(' | ')}`);
  for (const g of logGaps) findings.push(`Log stall: ${g}`);
  if (maxStationaryMs > opts.stationaryLimitMs) {
    findings.push(`Longest stationary window: ${fmtDur(maxStationaryMs)} at ${maxStationaryAt} pos=[${maxStationaryPos}]`);
  }
  if (maxWaterSwimMs > opts.waterSwimLimitMs && maxWaterSwimHadBoatOrWood) {
    findings.push(`Long boat-less water swim: ${fmtDur(maxWaterSwimMs)} at ${maxWaterSwimAt} pos=[${maxWaterSwimPos}] while holding logs/planks or a boat`);
  } else if (maxWaterSwimMs > opts.waterSwimLimitMs) {
    findings.push(`Long water swim: ${fmtDur(maxWaterSwimMs)} at ${maxWaterSwimAt} pos=[${maxWaterSwimPos}]`);
  }
  if (woolAtNight) findings.push(`Sheltered >1m while carrying bed or 3+ wool`);
  if (swordIdleNether > 120) {
    findings.push(`High sword-held Nether snapshots (${swordIdleNether}s) — verify tool switching when digging`);
  }
  if (swordIdleOverworld > 180) {
    findings.push(`High sword-held Overworld snapshots outside combat (${swordIdleOverworld}s) — verify tool switching`);
  }
  if (wrongToolOverworld >= 4) {
    findings.push(`Wrong tool used in Overworld: ${wrongToolOverworld} block/log gain(s) without matching owned tool`);
  }
  if (wrongToolNether >= 4) {
    findings.push(`Wrong tool used in Nether: ${wrongToolNether} block/log gain(s) without matching owned tool`);
  }
  if (bareHandLogGains >= 2) {
    findings.push(`Chopped ${bareHandLogGains} log(s) with no axe (${bareHandLogWithCobble} while holding 3+ cobble) — craft stone/wooden axe first`);
  }
  if (bareHandWithPickaxeUnderground > 30) {
    findings.push(`Empty mainhand underground for ${bareHandWithPickaxeUnderground}s while holding a pickaxe`);
  }
  if (bareHandWithPickaxeNether > 30) {
    findings.push(`Empty mainhand in Nether for ${bareHandWithPickaxeNether}s while holding a pickaxe`);
  }
  if (brokenPickaxeAt) {
    findings.push(`Pickaxe broke or disappeared during run at ${brokenPickaxeAt} — verify backup pickaxe crafting`);
  }
  for (const b of stepBlowups) {
    findings.push(`Step time blowup: step ${b.step} took ${fmtDur(b.durationMs)} (budget ${fmtDur(b.budgetMs)}) for ${b.detail}`);
  }
  for (const pe of prematureExplores) {
    findings.push(`Premature exploration exit: step ${pe.step} stopped at ${pe.reach}m of ${pe.limit}m limit (${Math.round((pe.reach / pe.limit) * 100)}%) after ${fmtDur(pe.durationMs)}`);
  }
  for (const hy of lowHuntYields) {
    findings.push(`Low hunt yield: step ${hy.step} gained only ${hy.gained} ${hy.item}(s) in ${fmtDur(hy.durationMs)}`);
  }
  if (microSmeltCycles >= 2) {
    findings.push(`Micro-smelting waste: ${microSmeltCycles} tiny smelt cycle(s) (<= 2 items) out of ${smeltCycles} total`);
  }
  if (unrecoveredStations > 0) {
    findings.push(`Unrecovered placed utility station(s): ${unrecoveredStations} left behind (${placedStations} placed, ${recoveredStations} recovered)`);
  }
  if (unrecoveredStationDrops > 0) {
    findings.push(`Unrecovered station drop(s): ${unrecoveredStationDrops} broken station(s) lacked +1 pickup within 15s`);
  }
  for (const lp of spatialLoops) {
    findings.push(`Spatial loop detected at ${lp.at} (${lp.dim}): ${lp.reason}`);
  }
  for (const r of constructionWaste.reasons) {
    findings.push(`Construction waste: ${r}`);
  }
  if (tactical.respawnCheckStatus === 'WARN') {
    findings.push(`Tactical warning: entered Nether while carrying a bed in Overworld with no respawn point set`);
  }
  for (const em of exploreMetrics) {
    if (em.distanceTraveled >= 80 && em.efficiency < 0.25) {
      findings.push(
        `Low exploration progress: step ${em.step} traveled ${em.distanceTraveled.toFixed(0)}m for only ${em.netDisplacement.toFixed(0)}m net displacement (${(em.efficiency * 100).toFixed(0)}%)`,
      );
    }
  }

  // Hard efficiency gate invariants
  const gateFailures: GateFailure[] = [];
  if (maxStationaryMs > opts.stationaryLimitMs) {
    gateFailures.push({
      rule: 'stationary_gt_120s',
      value: Math.round(maxStationaryMs / 1000),
      threshold: `<= ${Math.round(opts.stationaryLimitMs / 1000)}s`,
      message: `Bot remained stationary (<0.5 blocks) for ${fmtDur(maxStationaryMs)} at ${maxStationaryAt} pos=[${maxStationaryPos}]`,
    });
  }
  if (tableCrafts > 1) {
    gateFailures.push({
      rule: 'repeated_table_craft',
      value: tableCrafts,
      threshold: '<= 1',
      message: `Crafted crafting_table ${tableCrafts} times`,
    });
  }
  if (furnaceCrafts > 1) {
    gateFailures.push({
      rule: 'repeated_furnace_craft',
      value: furnaceCrafts,
      threshold: '<= 1',
      message: `Crafted furnace ${furnaceCrafts} times`,
    });
  }
  if (bedCrafts > 1) {
    gateFailures.push({
      rule: 'repeated_bed_craft',
      value: bedCrafts,
      threshold: '<= 1',
      message: `Crafted bed ${bedCrafts} times`,
    });
  }
  if (bareHandLogWithCobble >= 2) {
    gateFailures.push({
      rule: 'bare_hand_log_with_cobble',
      value: bareHandLogWithCobble,
      threshold: '< 2',
      message: `Chopped ${bareHandLogWithCobble} log(s) bare-handed while holding 3+ cobblestone`,
    });
  }
  if (noPaths >= opts.noPathLimit) {
    gateFailures.push({
      rule: 'excessive_no_path',
      value: noPaths,
      threshold: `< ${opts.noPathLimit}`,
      message: `Hit ${noPaths} no_path occurrences`,
    });
  }
  if (spatialLoops.length > 0) {
    gateFailures.push({
      rule: 'spatial_loop',
      value: spatialLoops.length,
      threshold: '0',
      message: `Detected ${spatialLoops.length} spatial loop(s): ${spatialLoops[0].reason}`,
    });
  }
  if (unrecoveredStationDrops > 0) {
    gateFailures.push({
      rule: 'unrecovered_station_drop',
      value: unrecoveredStationDrops,
      threshold: '0',
      message: `${unrecoveredStationDrops} broken portable station(s) did not gain +1 in inventory within 15s`,
    });
  }
  if (constructionWaste.wastedConstruction) {
    gateFailures.push({
      rule: 'wasted_construction',
      value: constructionWaste.recentBlockCount,
      threshold: '< 12 blocks / 120s for < 8m net',
      message: `Placed ${constructionWaste.recentBlockCount} nav blocks for ${constructionWaste.netDisplacement}m net displacement`,
    });
  }
  if (constructionWaste.multiDirBridge) {
    gateFailures.push({
      rule: 'multi_dir_bridge',
      value: constructionWaste.cardinalDirs.join(','),
      threshold: '< 2 cardinal dirs',
      message: `Multi-direction bridge/breakout along [${constructionWaste.cardinalDirs.join(', ')}]`,
    });
  }
  if (constructionWaste.unnecessaryBridging) {
    gateFailures.push({
      rule: 'unnecessary_bridging',
      value: constructionWaste.unnecessaryCount,
      threshold: '< 2 shallow non-hazard bridges',
      message: `Bridged/scaffolded ${constructionWaste.unnecessaryCount} time(s) over shallow non-hazard drops (dropBelow <= 2)`,
    });
  }
  if (reflexThrashCount >= 6) {
    gateFailures.push({
      rule: 'reflex_thrash',
      value: reflexThrashCount,
      threshold: '< 6 repeats / 60s',
      message: `Reflex "${reflexThrashTop}" repeated ${reflexThrashCount}x within 60s`,
    });
  }
  if (reflexCycleThrashCount >= 8) {
    gateFailures.push({
      rule: 'reflex_cycle_thrash',
      value: reflexCycleThrashCount,
      threshold: '< 8 takeovers / 15s',
      message: `Reflex "${reflexCycleThrashTop}" took over ${reflexCycleThrashCount}x within 15s`,
    });
  }
  if (drownBurstMax >= 4) {
    gateFailures.push({
      rule: 'drown_repeat',
      value: drownBurstMax,
      threshold: '< 4 / 120s',
      message: `Drowning reflex triggered ${drownBurstMax}x within 120s`,
    });
  }
  if (postLedgeFalls > 0) {
    gateFailures.push({
      rule: 'post_ledge_fall',
      value: postLedgeFalls,
      threshold: '0',
      message: `${postLedgeFalls} fall death(s) occurred within 30s of a ledge stop or high-drop bridge`,
    });
  }

  return {
    runDir: dir,
    generatedAt: new Date().toISOString(),
    commit,
    dirty,
    steps,
    metrics: {
      furnaceCrafts,
      tableCrafts,
      bedCrafts,
      coalNoProgress,
      noPaths,
      drownReflex,
      drownBurstMax,
      reflexThrashCount,
      reflexThrashTop,
      reflexCycleThrashCount,
      reflexCycleThrashTop,
      postLedgeFalls,
      deaths: deaths.length,
      maxStationaryMs,
      maxStationaryAt,
      maxStationaryPos,
      maxWaterSwimMs,
      maxWaterSwimAt,
      maxWaterSwimPos,
      maxWaterSwimHadBoatOrWood,
      woolAtNight,
      swordIdleNether,
      swordIdleOverworld,
      wrongToolOverworld,
      wrongToolNether,
      wrongToolLogGains,
      bareHandLogGains,
      bareHandLogWithCobble,
      bareHandWithPickaxeUnderground,
      bareHandWithPickaxeNether,
      smeltCycles,
      microSmeltCycles,
      placedStations,
      recoveredStations,
      unrecoveredStations,
      unrecoveredStationDrops,
      spatialLoops,
      constructionWaste,
      navBlockCount: navBlocks.length,
      tacticEventCount: tacticEvents.length,
      tactical,
      nightWaitMs,
      nightWaitCount,
      stepBlowups,
      lowHuntYields,
      exploreMetrics,
      logGaps,
    },
    findings,
    gateFailures,
    efficiencyPassed: gateFailures.length === 0,
  };
}

export function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [
    `# Run Audit`,
    '',
    `- Run folder: \`${report.runDir}\``,
    `- Generated: ${report.generatedAt}`,
    `- Code: \`${report.commit ?? 'unknown'}\` (dirty: ${report.dirty === undefined ? 'unknown' : report.dirty ? 'yes' : 'no'})`,
    `- Efficiency gate: **${report.efficiencyPassed ? 'PASS' : 'FAIL'}**`,
    '',
  ];

  if (report.steps.length) {
    lines.push('## Slowest Steps', '', '| Step | Duration | Share | Status | Detail |', '| --- | --- | --- | --- | --- |');
    for (const s of [...report.steps].sort((a, b) => b.durationMs - a.durationMs).slice(0, 8)) {
      lines.push(`| ${s.step} | ${fmtDur(s.durationMs)} | ${s.pct.toFixed(1)}% | ${s.status} | \`${s.detail}\` |`);
    }
    lines.push('');
  }

  lines.push('## Efficiency Gate', '');
  if (!report.gateFailures.length) {
    lines.push('All hard efficiency invariants passed.');
  } else {
    for (const g of report.gateFailures) {
      lines.push(`- **${g.rule}** (${g.value}, limit ${g.threshold}): ${g.message}`);
    }
  }
  lines.push('');

  lines.push('## Findings', '');
  if (!report.findings.length) {
    lines.push('(none)');
  } else {
    for (const f of report.findings) lines.push(`- ${f}`);
  }
  lines.push('');

  if (report.metrics.exploreMetrics.length) {
    lines.push('## Exploration Progress', '', '| Step | Duration | Net | Traveled | Efficiency |', '| --- | --- | --- | --- | --- |');
    for (const em of report.metrics.exploreMetrics) {
      lines.push(`| ${em.step} | ${fmtDur(em.durationMs)} | ${em.netDisplacement.toFixed(0)}m | ${em.distanceTraveled.toFixed(0)}m | ${(em.efficiency * 100).toFixed(0)}% |`);
    }
    lines.push('');
  }

  const m = report.metrics;
  lines.push(
    '## Key Metrics',
    '',
    `- Crafts: table=${m.tableCrafts}, furnace=${m.furnaceCrafts}, bed=${m.bedCrafts}`,
    `- Stations: placed=${m.placedStations}, recovered=${m.recoveredStations}, unrecovered=${m.unrecoveredStations}, missedDrops=${m.unrecoveredStationDrops}`,
    `- Spatial loops: ${m.spatialLoops.length} · Respawn staged before Nether: ${m.tactical.respawnCheckStatus} (events=${m.tactical.respawnSetCount})`,
    `- Nav construction: blocks=${m.navBlockCount}, tactics=${m.tacticEventCount}, multiDirBridge=${m.constructionWaste.multiDirBridge}, wasted=${m.constructionWaste.wastedConstruction}, unnecessary=${m.constructionWaste.unnecessaryBridging}`,
    `- Smelting: cycles=${m.smeltCycles}, microCycles=${m.microSmeltCycles}`,
    `- Pathing & hazards: noPaths=${m.noPaths}, drownReflex=${m.drownReflex}, postLedgeFalls=${m.postLedgeFalls}, deaths=${m.deaths}`,
    `- Max stationary: ${fmtDur(m.maxStationaryMs)}${m.maxStationaryAt ? ` at ${m.maxStationaryAt} [${m.maxStationaryPos}]` : ''}`,
    `- Max water swim: ${fmtDur(m.maxWaterSwimMs)}${m.maxWaterSwimAt ? ` at ${m.maxWaterSwimAt} [${m.maxWaterSwimPos}] boatOrWood=${m.maxWaterSwimHadBoatOrWood}` : ''}`,
    `- Tooling: bareHandLogGains=${m.bareHandLogGains} (withCobble=${m.bareHandLogWithCobble}), wrongToolOW=${m.wrongToolOverworld}, wrongToolNether=${m.wrongToolNether}, swordIdleOW=${m.swordIdleOverworld}s, swordIdleNether=${m.swordIdleNether}s`,
    '',
  );

  return lines.join('\n');
}

export function writeAuditFiles(runDir: string, report: AuditReport): { jsonPath: string; mdPath: string } {
  const jsonPath = join(runDir, 'audit.json');
  const mdPath = join(runDir, 'audit.md');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath, formatAuditMarkdown(report));
  return { jsonPath, mdPath };
}
