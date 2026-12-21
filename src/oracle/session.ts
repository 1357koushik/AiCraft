import fs from 'fs';
import { RconClient } from './rcon.js';
import { LogTailer, parseServerLogLine, isAssistingCommand, ServerLogEntry } from './log.js';
import { readAdvancements, readStats, diffStats, shortId } from './files.js';
import { snapshotPlayer, hasAdvancement, trackStat, readScore, PlayerSnapshot, testBlock, countRegion, containerItems, countEntities, readBlockData, readEntityData, locateStructure, countBlocksNear } from './probe.js';
import { TaskExpectations, Evidence, OwnerDistanceSample, CheckResult, evaluateExpectations, hasExpectations, hasWorldExpectations, WorldEvidence, dataMatches, EntityDataCheck } from './expect.js';
import { offlinePlayerUuid } from './uuid.js';

/**
 * Judges one run using only server-side evidence: RCON reads, the bot_oracle
 * event log, the server log and the world's stats/advancement files. The bot's
 * own reports are never consulted.
 */

export type VerdictStatus = 'PASS' | 'FAIL' | 'ASSISTED' | 'UNVERIFIED' | 'ERROR';

export interface Verdict {
  status: VerdictStatus;
  reason: string;
  /** The world seed the run used ("random" when none was set); filled in by the judged-run harness. */
  seed?: string;
  /** The game rules the measured part ran under (doMobSpawning, doDaylightCycle, ...), read by RCON after setup. */
  gameRules?: Record<string, string>;
  /** The git commit the run's code came from, and whether tracked files had uncommitted changes then. */
  commit?: string;
  dirty?: boolean;
  checks: CheckResult[];
  /** Commands that changed the game during the measured window. */
  assists: string[];
  /**
   * Commands the task file declared as things the world does to the bot ("events": a kill, a mob, nightfall),
   * run by the harness during the measured window. They are the test, not help, so they are listed apart.
   */
  worldEvents?: string[];
  deaths: number;
  deathMessages: string[];
  /** Places where two server-side sources disagreed. */
  discrepancies: string[];
  /** A harness check on the test setup failed: the run says nothing about the bot. */
  harnessFault?: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  finalSnapshot: PlayerSnapshot | null;
}

export interface SessionOptions {
  rcon: RconClient;
  logPath: string;
  worldDir: string;
  bot: string;
  owners: string[];
  expect: TaskExpectations;
  /** NDJSON file receiving every snapshot and classified log entry. */
  timelinePath: string;
}

export interface LiveStatus {
  met: boolean;
  checks: CheckResult[];
  snapshot: PlayerSnapshot;
}

export class OracleSession {
  private readonly tailer: LogTailer;
  private readonly botUuid: string;
  private readonly timeline: fs.WriteStream;
  private measuring = false;
  private startedAt = new Date();
  private baselineStats: Record<string, number> = {};
  private statObjectives = new Map<string, string>();
  private liveAdvancements = new Set<string>();
  private lastOnlineSnapshot: PlayerSnapshot | null = null;
  private deaths = 0;
  private deathMessages: string[] = [];
  private assists: string[] = [];
  private worldEvents: string[] = [];
  /** Declared event commands sent over RCON whose log line has not been seen yet. */
  private pendingEvents: string[] = [];
  private discrepancies: string[] = [];
  private pollCount = 0;
  private lastWorld: WorldEvidence | undefined;
  private lastOwnerSnapshot: PlayerSnapshot | null = null;
  private ownerDistances: OwnerDistanceSample[] = [];
  private ownerBaselineStats: Record<string, number> = {};
  private ownerDamageObjective: string | null = null;
  private ownerDamageLive = 0;
  /** Expected advancements the bot already had at t0. */
  private advancementsAtStart = new Set<string>();
  private harnessChecksDone = new Set<number>();
  private harnessFaults: string[] = [];

  constructor(private readonly options: SessionOptions) {
    this.tailer = new LogTailer(options.logPath);
    this.botUuid = offlinePlayerUuid(options.bot);
    this.timeline = fs.createWriteStream(options.timelinePath, { flags: 'a' });
  }

  private record(entry: Record<string, unknown>): void {
    this.timeline.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  }

  /** Setup before the bot joins. Everything after the t0 mark is measured. */
  async begin(): Promise<void> {
    const { rcon, expect } = this.options;
    this.baselineStats = readStats(this.options.worldDir, this.botUuid);
    let index = 0;
    for (const key of Object.keys(expect.stats ?? {})) {
      this.statObjectives.set(key, await trackStat(rcon, index++, key));
    }
    const owner = this.options.owners[0];
    if (owner && expect.ownerDamageTakenMax !== undefined) {
      this.ownerBaselineStats = readStats(this.options.worldDir, offlinePlayerUuid(owner));
      this.ownerDamageObjective = await trackStat(rcon, 90, 'custom:damage_taken');
    }
    // An advancement the bot already has cannot be earned in this run: note them before measuring starts.
    const fileAtStart = readAdvancements(this.options.worldDir, this.botUuid);
    for (const adv of expect.advancements ?? []) {
      const id = shortId(adv);
      if (fileAtStart[id]?.done || (await hasAdvancement(rcon, this.options.bot, id).catch(() => false))) this.advancementsAtStart.add(id);
    }
    this.startedAt = new Date();
    await rcon.command('function bot_oracle:mark {label:"t0"}');
    this.record({ kind: 'mark', label: 't0' });
    // The measured window opens when the mark appears in the server log. If it never does, nothing after it
    // (commands, deaths) would be counted, so treat that as a harness failure rather than judging blind.
    const deadline = Date.now() + 10000;
    while (!this.measuring && Date.now() < deadline) {
      this.drainLog();
      if (!this.measuring) await new Promise((r) => setTimeout(r, 200));
    }
    if (!this.measuring) {
      throw new Error('The bot_oracle t0 mark never appeared in the server log; is the datapack loaded? Refusing to judge this run.');
    }
  }

  private drainLog(): void {
    const players = [this.options.bot, ...this.options.owners];
    for (const line of this.tailer.poll()) {
      const entry = parseServerLogLine(line, players);
      if (!entry || entry.kind === 'other') continue;
      this.onLogEntry(entry);
    }
  }

  private onLogEntry(entry: ServerLogEntry): void {
    if (entry.kind === 'oracle' && entry.event.ev === 'mark' && entry.event.label === 't0') {
      this.measuring = true;
    }
    this.record({ kind: 'log', entry: { ...entry, raw: undefined } });
    if (entry.kind === 'join' && entry.player !== this.options.bot && !this.options.owners.includes(entry.player)) {
      const guest = entry.player;
      this.record({ kind: 'spectator_join', player: guest });
      void (async () => {
        try {
          await this.options.rcon.command(`gamemode spectator ${guest}`);
          await this.options.rcon.command(`tp ${guest} ${this.options.bot}`);
        } catch {
          // Guest may have left before RCON processed the command.
        }
      })();
    }
    if (!this.measuring) return;
    if (entry.kind === 'oracle' && entry.event.ev === 'death' && entry.event.uuid === this.botUuid) {
      this.deaths++;
    }
    if (entry.kind === 'player_message' && entry.player === this.options.bot) {
      this.deathMessages.push(`${entry.time} ${entry.player} ${entry.text}`);
    }
    if (isAssistingCommand(entry, this.options.bot) && entry.kind === 'command') {
      // Each RCON command prints one feedback line; the harness is the only RCON client, so the next one after a
      // declared event is that event.
      const declared = entry.source === 'Rcon' ? this.pendingEvents.shift() : undefined;
      if (declared) this.worldEvents.push(`${entry.time} ${declared} -> ${entry.feedback}`);
      else this.assists.push(`${entry.time} [${entry.source}] ${entry.feedback}`);
    }
  }

  /** Call right before the harness sends a declared world event (JudgedSpec.events), so it is not counted as help. */
  declareEvent(command: string): void {
    this.pendingEvents.push(command);
  }

  /** Reads the block, region and container checks. Regions are skipped unless `withRegions` (they are slow). */
  private async worldEvidence(withRegions: boolean): Promise<WorldEvidence | undefined> {
    const { rcon, expect } = this.options;
    if (!hasWorldExpectations(expect)) return undefined;
    const blocks: boolean[] = [];
    for (const b of expect.blocks ?? []) blocks.push(await testBlock(rcon, b.x, b.y, b.z, b.block, b.dimension));
    const regions: WorldEvidence['regions'] = [];
    if (withRegions) {
      for (const r of expect.regions ?? []) regions.push(await countRegion(rcon, r.from, r.to, r.block, r.dimension));
    } else if (this.lastWorld) {
      regions.push(...this.lastWorld.regions);
    }
    const containers: WorldEvidence['containers'] = [];
    for (const c of expect.containers ?? []) containers.push(await containerItems(rcon, c.x, c.y, c.z, c.dimension));
    const entities: number[] = [];
    for (const e of expect.entities ?? []) entities.push(await countEntities(rcon, e.type, e.x, e.y, e.z, e.radius, e.dimension));
    const blockData: WorldEvidence['blockData'] = [];
    for (const b of expect.blockData ?? []) blockData.push(await readBlockData(rcon, b.x, b.y, b.z, b.path, b.dimension));
    const entityData: WorldEvidence['entityData'] = [];
    for (const e of expect.entityData ?? []) entityData.push(await readEntityData(rcon, entitySelector(e), e.path, e.dimension));
    this.lastWorld = { blocks, regions, containers, entities, blockData, entityData };
    return this.lastWorld;
  }

  /** Runs the test-setup checks that are due; each runs once. A failure is a harness fault, not the bot's. */
  private async runHarnessChecks(): Promise<void> {
    const { rcon, expect } = this.options;
    const elapsed = (Date.now() - this.startedAt.getTime()) / 1000;
    for (const [i, h] of (expect.harnessChecks ?? []).entries()) {
      if (this.harnessChecksDone.has(i) || elapsed < h.afterSec) continue;
      this.harnessChecksDone.add(i);
      for (const b of h.blocks ?? []) {
        if (!(await testBlock(rcon, b.x, b.y, b.z, b.block, b.dimension))) this.harnessFaults.push(`at ${h.afterSec} s no ${b.block} at ${b.x} ${b.y} ${b.z}`);
      }
      for (const b of h.blockData ?? []) {
        const v = await readBlockData(rcon, b.x, b.y, b.z, b.path, b.dimension);
        if (!dataMatches(v, b)) this.harnessFaults.push(`at ${h.afterSec} s block data ${b.path} at ${b.x} ${b.y} ${b.z} was ${v === null ? 'absent' : JSON.stringify(v)}`);
      }
      this.record({ kind: 'harness_check', index: i, faults: this.harnessFaults });
    }
  }

  private async liveEvidence(snapshot: PlayerSnapshot): Promise<Evidence> {
    const { rcon, bot, expect } = this.options;
    if (snapshot.online) {
      for (const adv of expect.advancements ?? []) {
        const id = shortId(adv);
        if (this.advancementsAtStart.has(id)) continue;
        if (!this.liveAdvancements.has(id) && (await hasAdvancement(rcon, bot, id))) this.liveAdvancements.add(id);
      }
    }
    const statDeltas: Record<string, number> = {};
    for (const [key, objective] of this.statObjectives) statDeltas[key] = await readScore(rcon, bot, objective);
    // Regions cost one query per block, so they are re-read every fifth poll; the rest every poll.
    const world = await this.worldEvidence(this.pollCount++ % 5 === 0);
    const daytime = await this.readDaytime();
    return { advancementsAtStart: this.advancementsAtStart, items: snapshot.items, advancements: this.liveAdvancements, statDeltas, dimension: snapshot.dimension, deaths: this.deaths, world, pos: snapshot.pos, equipment: snapshot.equipment, ...(snapshot.food !== undefined ? { food: snapshot.food } : {}), ...(daytime !== undefined ? { daytime } : {}), ...this.ownerEvidence() };
  }

  /** The world's `time query daytime` (0..23999) when the run expects something of it; undefined otherwise or if unreadable. */
  private async readDaytime(): Promise<number | undefined> {
    if (this.options.expect.daytime === undefined) return undefined;
    try {
      const m = (await this.options.rcon.command('time query daytime')).match(/is (\d+)/);
      return m ? parseInt(m[1], 10) : undefined;
    } catch {
      return undefined;
    }
  }

  private ownerEvidence(): Pick<Evidence, 'ownerItems' | 'ownerDistances' | 'ownerDamageTaken'> {
    if (!this.options.owners.length) return {};
    const ownerDamageTaken = this.ownerDamageObjective ? this.ownerDamageLive / 10 : undefined;
    return { ownerItems: this.lastOwnerSnapshot?.items, ownerDistances: this.ownerDistances, ownerDamageTaken };
  }

  /** One observation: snapshot, new log lines, and a live check of the expectations. */
  async poll(): Promise<LiveStatus> {
    const { rcon, bot, owners, expect } = this.options;
    const snapshot = await snapshotPlayer(rcon, bot);
    if (snapshot.online) this.lastOnlineSnapshot = snapshot;
    this.record({ kind: 'snapshot', player: snapshot });
    let ownerNow: PlayerSnapshot | null = null;
    for (const owner of owners) {
      const ownerSnapshot = await snapshotPlayer(rcon, owner);
      if (ownerSnapshot.online) this.record({ kind: 'snapshot', player: ownerSnapshot });
      if (owner === owners[0]) ownerNow = ownerSnapshot;
    }
    if (ownerNow) {
      if (ownerNow.online) this.lastOwnerSnapshot = ownerNow;
      if (ownerNow.online && this.ownerDamageObjective) {
        try {
          this.ownerDamageLive = await readScore(rcon, owners[0], this.ownerDamageObjective);
        } catch {
          // keep the last reading
        }
      }
      const b = snapshot.pos;
      const o = ownerNow.pos;
      this.ownerDistances.push({ t: Date.now(), d: snapshot.online && ownerNow.online && b && o ? Math.hypot(b[0] - o[0], b[1] - o[1], b[2] - o[2]) : null });
    }
    this.drainLog();
    try {
      await this.runHarnessChecks();
    } catch (err) {
      this.harnessFaults.push(`harness check could not run: ${(err as Error).message}`);
    }
    const evidence = await this.liveEvidence(snapshot.online ? snapshot : this.lastOnlineSnapshot ?? snapshot);
    const checks = evaluateExpectations(expect, evidence, { stats: 'scoreboard stat objective', advancements: 'advancement selector' });
    const met = hasExpectations(expect) && checks.length > 0 && checks.every((c) => c.ok);
    return { met, checks, snapshot };
  }

  /** Final verdict. Saves the world first so stat and advancement files are current. */
  async finish(endReason: string, opts: { error?: boolean } = {}): Promise<Verdict> {
    const { rcon, worldDir, expect } = this.options;
    let snapshot: PlayerSnapshot | null = this.lastOnlineSnapshot;
    try {
      const live = await this.poll();
      if (live.snapshot.online) snapshot = live.snapshot;
      await rcon.command('save-all flush');
    } catch (err) {
      this.discrepancies.push(`Final RCON read failed: ${(err as Error).message}`);
    }
    // Give the log writer a moment to flush the last lines.
    await new Promise((r) => setTimeout(r, 500));
    this.drainLog();

    const fileStats = diffStats(this.baselineStats, readStats(worldDir, this.botUuid));
    const fileAdvancements = new Set(
      Object.entries(readAdvancements(worldDir, this.botUuid))
        .filter(([, v]) => v.done)
        .map(([k]) => k)
    );
    for (const [key, objective] of this.statObjectives) {
      let score = 0;
      try {
        score = await readScore(rcon, this.options.bot, objective);
      } catch {
        continue;
      }
      if (score !== (fileStats[key] ?? 0)) {
        this.discrepancies.push(`stat ${key}: scoreboard says ${score}, stats file says ${fileStats[key] ?? 0}`);
      }
    }
    for (const id of this.liveAdvancements) {
      if (!fileAdvancements.has(id)) this.discrepancies.push(`advancement ${id}: selector said done, file does not`);
    }

    let world: WorldEvidence | undefined;
    try {
      world = await this.worldEvidence(true);
    } catch (err) {
      this.discrepancies.push(`World check failed: ${(err as Error).message}`);
    }
    const daytimeNow = await this.readDaytime();
    let structureDistance: number | null | undefined;
    if (expect.nearStructure && snapshot?.pos) {
      try {
        structureDistance = await locateStructure(rcon, expect.nearStructure.structure, snapshot.pos, snapshot.dimension);
      } catch (err) {
        this.discrepancies.push(`Structure check failed: ${(err as Error).message}`);
      }
    }
    let nearBlocksCount: number | undefined;
    if (expect.nearBlocks && snapshot?.pos) {
      try {
        nearBlocksCount = await countBlocksNear(rcon, expect.nearBlocks.block, expect.nearBlocks.radius, snapshot.pos, snapshot.dimension);
      } catch (err) {
        this.discrepancies.push(`Block count check failed: ${(err as Error).message}`);
      }
    }
    let ownerDamageTaken: number | undefined;
    if (this.ownerDamageObjective) {
      // The stats file is the final word (it is what the server persists); the live scoreboard must agree with it.
      const fileDamage = (diffStats(this.ownerBaselineStats, readStats(worldDir, offlinePlayerUuid(this.options.owners[0])))['custom:damage_taken'] ?? 0);
      if (fileDamage !== this.ownerDamageLive) this.discrepancies.push(`owner damage_taken: scoreboard says ${this.ownerDamageLive}, stats file says ${fileDamage} (tenths of a hit point)`);
      ownerDamageTaken = fileDamage / 10;
    }
    const evidence: Evidence = {
      world,
      advancementsAtStart: this.advancementsAtStart,
      ...(structureDistance !== undefined ? { structureDistance } : {}),
      ...(nearBlocksCount !== undefined ? { nearBlocksCount } : {}),
      pos: snapshot?.pos,
      equipment: snapshot?.equipment,
      ...(snapshot?.food !== undefined ? { food: snapshot.food } : {}),
      items: snapshot?.items ?? {},
      advancements: fileAdvancements,
      statDeltas: fileStats,
      dimension: snapshot?.dimension,
      deaths: this.deaths,
      ...this.ownerEvidence(),
      ...(daytimeNow !== undefined ? { daytime: daytimeNow } : {}),
      ...(ownerDamageTaken !== undefined ? { ownerDamageTaken } : {}),
    };
    const checks = evaluateExpectations(expect, evidence, { stats: 'world stats file', advancements: 'world advancements file' });
    const allOk = checks.length > 0 && checks.every((c) => c.ok);

    let status: VerdictStatus;
    let reason: string;
    if (opts.error) {
      status = 'ERROR';
      reason = endReason;
    } else if (this.harnessFaults.length) {
      // The setup did not do what the test needs (a pen that never opened): nothing here says anything about the bot.
      status = 'ERROR';
      reason = `Harness check failed: ${this.harnessFaults.join('; ')}`;
    } else if (!hasExpectations(expect)) {
      status = 'UNVERIFIED';
      reason = `No server-checkable expectations were given (${endReason}). Evidence is recorded but nothing was judged.`;
    } else if (allOk && this.assists.length > 0) {
      status = 'ASSISTED';
      reason = `Expectations met, but ${this.assists.length} command(s) changed the game during the run.`;
    } else if (allOk) {
      status = 'PASS';
      reason = 'All expectations confirmed by the server.';
    } else {
      status = 'FAIL';
      reason = `${endReason}; failed: ${checks.filter((c) => !c.ok).map((c) => c.check).join(', ')}`;
    }

    const endedAt = new Date();
    const verdict: Verdict = {
      status,
      reason,
      checks,
      assists: this.assists,
      worldEvents: this.worldEvents,
      deaths: this.deaths,
      deathMessages: this.deathMessages,
      discrepancies: this.discrepancies,
      ...(this.harnessFaults.length ? { harnessFault: this.harnessFaults.join('; ') } : {}),
      startedAt: this.startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationSec: Math.round((endedAt.getTime() - this.startedAt.getTime()) / 1000),
      finalSnapshot: snapshot,
    };
    this.record({ kind: 'verdict', verdict });
    await new Promise<void>((r) => this.timeline.end(r));
    return verdict;
  }
}

export function formatVerdictMarkdown(taskText: string, runId: string, verdict: Verdict): string {
  const lines = [
    `# ${verdict.status}: ${taskText}`,
    '',
    `Run \`${runId}\` · ${verdict.durationSec} s · ${verdict.startedAt} → ${verdict.endedAt}`,
    ...(verdict.commit ? [`Code: \`${verdict.commit}\` (dirty: ${verdict.dirty ? 'yes' : 'no'})`] : []),
    '',
    verdict.reason,
    '',
    '## Checks (server-side evidence only)',
    '',
    '| Check | Expected | Actual | Result | Source |',
    '| --- | --- | --- | --- | --- |',
    ...verdict.checks.map((c) => `| ${c.check} | ${c.expected} | ${c.actual} | ${c.ok ? 'ok' : '**failed**'} | ${c.source} |`),
    '',
    `Deaths: ${verdict.deaths}${verdict.deathMessages.length ? ` (${verdict.deathMessages.join('; ')})` : ''}`,
    '',
    ...(verdict.gameRules ? [`Game rules: ${Object.entries(verdict.gameRules).map(([k, v]) => `${k}=${v}`).join(', ')}`, ''] : []),
    `Commands that changed the game during the run: ${verdict.assists.length ? '' : 'none'}`,
    ...verdict.assists.map((a) => `- ${a}`),
    ...(verdict.worldEvents?.length ? ['', 'World events the task declared (the test, not help):', ...verdict.worldEvents.map((e) => `- ${e}`)] : []),
  ];
  if (verdict.discrepancies.length) {
    lines.push('', '## Discrepancies between server sources', ...verdict.discrepancies.map((d) => `- ${d}`));
  }
  if (verdict.finalSnapshot) {
    const s = verdict.finalSnapshot;
    lines.push(
      '',
      '## Final bot state (RCON)',
      '',
      `- Online: ${s.online} · Dimension: ${s.dimension ?? '?'} · Position: ${s.pos?.map((n) => n.toFixed(1)).join(', ') ?? '?'} · Health: ${s.health ?? '?'} · Food: ${s.food ?? '?'}`,
      `- Items: ${Object.entries(s.items).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none'}`
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The selector for an entityData check: as given, or the nearest entity of its type within `near`. */
export function entitySelector(e: EntityDataCheck): string {
  if (e.selector) return e.selector;
  const n = e.near!;
  const type = e.type!.includes(':') ? e.type! : `minecraft:${e.type}`;
  return `@e[type=${type},x=${n.x},y=${n.y},z=${n.z},distance=..${n.radius},sort=nearest,limit=1]`;
}
