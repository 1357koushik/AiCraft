import fs from 'fs';
import { installVehicleFix } from '../connection/vehicle_fix.js';
import { manifestFromRun, refuseToSave, resolveCheckpoint, writeCheckpoint } from './checkpoint.js';
import { startStallWatch } from './stall_watch.js';
import { startHeartbeatWatchdog } from './heartbeat_watchdog.js';
import { MicroCheckpointRecorder } from './micro_checkpoint.js';
import { codeVersion, formatCodeVersion } from './version.js';
import { setTimelineSink } from '../utils/timeline_sink.js';
export { codeVersion };
import path from 'path';
import mineflayer, { Bot } from 'mineflayer';
import { pathfinder } from 'mineflayer-pathfinder';
import { HarnessServer, RunningServer } from './server.js';
import { OracleSession, Verdict, formatVerdictMarkdown } from '../oracle/session.js';
import { TaskExpectations, validateExpectations } from '../oracle/expect.js';
import { updatePathfinderMovements } from '../actions/techniques.js';
import { installPacketTrace } from '../utils/packet_trace.js';
import { applyProtocolFixes } from '../connection/protocol_fixes.js';
import { logDir } from '../utils/paths.js';
import { installReflexGuard } from '../reflexes/guard.js';
import { watchDeaths, stopWatchingDeaths } from '../survival/deaths.js';
import { PlacesMemory, setActivePlaces, startPlacesScan } from '../memory/places.js';
import { OwnerSim, OwnerSpec, DEFAULT_OWNER_NAME, validateOwnerSpec } from './owner_sim.js';

/**
 * One judged run with a bare bot (no old agent loop): fresh seeded world, setup commands before measuring
 * starts, then `body` drives the bot, then the server-side oracle gives the verdict. Shared by the plan runner
 * (hand-written step plans) and the brain runner (the LLM decision loop).
 */

export interface JudgedSpec {
  kind: 'plan' | 'brain';
  id: string;
  seed?: string;
  timeoutSec: number;
  setup?: string[];
  expect: TaskExpectations;
  checkpoint?: string;
  properties?: Record<string, string>;
  /** A scripted second player who plays the human owner. Joins after the bot, before measuring starts. */
  owner?: OwnerSpec;
  /**
   * Things the world does to the bot while it is measured, run by the harness over RCON at `at` seconds after
   * measuring starts: a mob attack, a death (`kill dragonai`), nightfall. The test's environment, never help for the
   * bot; each is logged in the run.
   */
  events?: WorldEvent[];
  /** When the bot is disconnected (kicked, timed out) during the measured window, connect it again, as a real server connection would. */
  reconnect?: boolean;
}

/**
 * A timed thing during the measured window: a server command, or `restart: true`, which restarts the bot the way a
 * process restart would (its memory and the companion's queue come back from disk, nothing from the old objects).
 */
export type WorldEvent = { at: number; command: string; restart?: undefined; testInput?: boolean } | { at: number; restart: true; command?: undefined };

/**
 * Commands that help the bot (items, effects, enchantments, experience, a teleport). Declared as an event they still
 * count as assists, unless the scenario marks the event `testInput: true` (a hand-off the test is about, such as the
 * owner giving cobblestone). The second audit found any command could be filed as a world event.
 */
export const HELPING_COMMAND = /^(give|effect\s+give|enchant|item\s+replace|xp|experience|attribute|tp|teleport)\b/;

/** Throws on a malformed events list, so a bad task file fails before the server starts. */
/** Game rules read into every verdict, and reset to these defaults at a checkpoint start. */
export const DEFAULT_RULES: Record<string, string> = { doMobSpawning: 'true', doDaylightCycle: 'true', doWeatherCycle: 'true', doFireTick: 'true', keepInventory: 'false' };

export function validateEvents(events: unknown): WorldEvent[] {
  if (events === undefined) return [];
  if (!Array.isArray(events)) throw new Error('"events" must be a list of {at, command}');
  return events.map((e, i): WorldEvent => {
    const at = (e as any)?.at;
    const command = (e as any)?.command;
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0 || at > 86400) throw new Error(`events[${i}].at must be seconds between 0 and 86400`);
    if ((e as any)?.restart !== undefined) {
      if ((e as any).restart !== true || Object.keys(e as object).length !== 2) throw new Error(`events[${i}] must be exactly {at, restart: true}`);
      return { at, restart: true };
    }
    if (typeof command !== 'string' || !command.trim() || command.startsWith('/')) throw new Error(`events[${i}].command must be a server command without the leading slash`);
    const testInput = (e as any)?.testInput;
    if (testInput !== undefined && testInput !== true) throw new Error(`events[${i}].testInput must be true when given`);
    if (Object.keys(e as object).length !== (testInput ? 3 : 2)) throw new Error(`events[${i}] must have exactly "at", "command" and optionally "testInput"`);
    return testInput ? { at, command: command.trim(), testInput: true } : { at, command: command.trim() };
  });
}

export interface BodyContext {
  bot: Bot;
  signal: AbortSignal;
  log: (line: string) => void;
  runDir: string;
  /**
   * Called with the new bot after each reconnect or restart (and with null when the old one goes). `restart` is true
   * for a restart: the body must drop what it holds in memory and rebuild it from disk, as a new process would.
   */
  onBotChange?: (fn: (bot: Bot | null, info: { restart: boolean }) => void | Promise<void>) => void;
  /** Restarts the bot now (see WorldEvent restart) and resolves with the new one. */
  restartBot?: (reason: string) => Promise<Bot>;
}

/** Remembered entries in a places memory: named places plus every sighting. */
export function placesCount(p: PlacesMemory): number {
  const d = p.data;
  const sum = (m: Record<string, unknown[]>) => Object.values(m).reduce((n, l) => n + l.length, 0);
  return Object.keys(d.named).length + sum(d.resources) + sum(d.structures) + Object.keys(d.containers ?? {}).length;
}

/** How long after the time limit a run that does not stop is judged without waiting for it. */
export const HARD_STOP_GRACE_MS = 60000;

export interface BodyOutput {
  /** Why the run ended, shown in the verdict ("plan completed: ...", "brain done: ..."). */
  endReason: string;
  /** Extra markdown appended to verdict.md. */
  summaryMarkdown?: string;
  /**
   * Set when the agent's own run did not finish (a plan stopped at a failed step). Such a run is never a PASS, even
   * when the end checks hold: phase8_end_walk passed 7 times on seed 20261109 with the bot never leaving the
   * platform, because its only position check was "end near the platform".
   */
  unfinished?: string;
}

/** A PASS whose run did not finish becomes a FAIL; any other verdict is kept. */
export function failUnfinished<V extends { status: string; reason: string }>(verdict: V, unfinished: string | undefined): V {
  if (!unfinished || verdict.status !== 'PASS') return verdict;
  return { ...verdict, status: 'FAIL', reason: `${unfinished}; the end checks held, but a run that did not finish is not a pass` };
}

export interface JudgedOutput {
  runId: string;
  runDir: string;
  verdict: Verdict;
}

function stampNow(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '_');
}

/**
 * Creates the run folder atomically. Runs started in the same second (parallel slots) get "-2", "-3", ... instead of
 * sharing a folder and overwriting each other's evidence.
 */
export function claimRunDir(runsRoot: string, base: string): { runId: string; runDir: string } {
  fs.mkdirSync(runsRoot, { recursive: true });
  for (let n = 1; ; n++) {
    const runId = n === 1 ? base : `${base}-${n}`;
    const runDir = path.join(runsRoot, runId);
    try {
      fs.mkdirSync(runDir);
      return { runId, runDir };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export function errorVerdict(message: string): Verdict {
  const now = new Date().toISOString();
  return { status: 'ERROR', reason: message, checks: [], assists: [], deaths: 0, deathMessages: [], discrepancies: [], startedAt: now, endedAt: now, durationSec: 0, finalSnapshot: null };
}

async function connectBot(port: number, username: string): Promise<Bot> {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port, username, version: '1.21.6', auth: 'offline' });
  installVehicleFix(bot);
  bot.loadPlugin(pathfinder);
  applyProtocolFixes(bot);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The bot did not spawn within 60 s.')), 60000);
    bot.once('spawn', () => {
      clearTimeout(timer);
      resolve();
    });
    bot.once('kicked', (reason) => reject(new Error(`Kicked: ${reason}`)));
    bot.once('error', reject);
  });
  updatePathfinderMovements(bot);
  return bot;
}

export async function runJudged(
  spec: JudgedSpec,
  body: (ctx: BodyContext) => Promise<BodyOutput>,
  opts: { botName?: string; log?: (l: string) => void; extraFiles?: Record<string, unknown>; saveCheckpoint?: string; saveMicroCheckpoints?: boolean; fastNight?: boolean } = {}
): Promise<JudgedOutput> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const botName = opts.botName ?? 'dragonai';
  validateExpectations(spec.expect);
  codeVersion(); // pinned now: the code this run uses is the code loaded at its start
  if (spec.owner) validateOwnerSpec(spec.owner);
  const ownerName = spec.owner ? spec.owner.name ?? DEFAULT_OWNER_NAME : undefined;
  if (!ownerName && (spec.expect.ownerInventory || spec.expect.nearOwner || spec.expect.ownerDamageTakenMax !== undefined)) throw new Error('ownerInventory, nearOwner and ownerDamageTakenMax need an "owner" block in the task.');

  const { runId, runDir } = claimRunDir(path.resolve(logDir('runs')), `${spec.kind}_${stampNow()}_${spec.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}`);
  for (const [name, content] of Object.entries(opts.extraFiles ?? {})) {
    fs.writeFileSync(path.join(runDir, name), JSON.stringify(content, null, 2));
  }
  const fileLog = fs.createWriteStream(path.join(runDir, `${spec.kind}.log`));
  // A frozen main thread runs nothing else: catch it, write where it was stuck, and end the run (see stall_watch.ts).
  const stopStallWatch = startStallWatch(path.join(runDir, 'stall.txt'));
  let microRecorder: MicroCheckpointRecorder | null = null;
  const fastNight = Boolean(opts.fastNight || process.env.AICRAFT_FAST_NIGHT === '1');
  let lastFastNightAt = 0;
  let running: RunningServer | null = null;
  let bot: Bot | null = null;
  const runLog = (line: string) => {
    fileLog.write(`${new Date().toISOString()} ${line}\n`);
    microRecorder?.onLogLine(line);
    log(line);
    if (
      fastNight &&
      running &&
      /^\[shelter\] waiting_for_morning\b/.test(line) &&
      /overworld/.test(String((bot as any)?.game?.dimension ?? 'overworld')) &&
      Date.now() - lastFastNightAt > 5000
    ) {
      lastFastNightAt = Date.now();
      void running.rcon
        .command('time set day')
        .then((res) => {
          const msg = `[fast-night] skipped morning wait via RCON time set day -> ${String(res).trim()} (non-acceptance)`;
          fileLog.write(`${new Date().toISOString()} ${msg}\n`);
          log(msg);
        })
        .catch((err) => {
          const msg = `[fast-night] time set day failed: ${(err as Error).message}`;
          fileLog.write(`${new Date().toISOString()} ${msg}\n`);
          log(msg);
        });
    }
  };
  runLog(`[version] ${formatCodeVersion(codeVersion())}`);

  const server = new HarnessServer({ players: ownerName ? [botName, ownerName] : [botName] });
  // The slot decides the instance folder and ports, so it is claimed before the world is made.
  await server.claim(log);
  server.ensureInstance();
  // A checkpoint is looked up by name ("end_arrival/{seed}") and must have a valid manifest; its places memory comes too.
  const checkpoint = spec.checkpoint ? resolveCheckpoint(spec.checkpoint, spec.seed) : null;
  const gameRules: Record<string, string> = {};
  if (checkpoint) {
    log(`[${spec.kind}] starting from checkpoint ${checkpoint.dir} (${checkpoint.manifest.kind}${checkpoint.manifest.sourceRunId ? ` from ${checkpoint.manifest.sourceRunId}` : ''})`);
    const placesFrom = path.join(checkpoint.dir, 'places.json');
    if (fs.existsSync(placesFrom)) fs.copyFileSync(placesFrom, path.join(runDir, 'places.json'));
  }
  const world = { name: runId, seed: spec.seed, checkpointDir: checkpoint?.worldDir, properties: spec.properties };
  server.prepareWorld(world);
  log(`[${spec.kind}] run ${runId}: starting server (seed ${spec.seed ?? 'random'})`);

  let owner: OwnerSim | null = null;
  let verdict: Verdict;
  let summary = '';
  let stopReflexes = null as (() => void) | null;
  let stopPlaces = null as (() => void) | null;
  let stopWatchdog = null as (() => void) | null;
  try {
    running = await server.start(world, { stdoutPath: path.join(runDir, 'server-stdout.log') });
    if (process.env.AICRAFT_PACKET_TRACE !== '0') process.env.AICRAFT_PACKET_TRACE = '1';
    bot = await connectBot(server.port, botName);
    installPacketTrace(bot, path.join(runDir, 'packets.ndjson'));
    if (ownerName) {
      // The instance folder is shared with queued runs, which rewrite whitelist.json with only their own players
      // before this server read it, so write ours again and make the running server re-read it.
      server.writeWhitelist();
      runLog(`[setup] whitelist reload -> ${(await running.rcon.command('whitelist reload')).trim()}`);
      owner = await OwnerSim.join(server.port, ownerName);
      runLog(`[owner] ${ownerName} joined`);
    }
    await bot.waitForTicks(40);
    // Reflexes run for the whole measured part: fight, flee, eat, escape lava and drowning, then let the skill resume.
    // The death log starts now, so a death during setup or the run is known with what the bot carried.
    // A run that allows no deaths has failed at the first one: stop it there. Stage 5 on seed 42 died in lava with its
    // kit and then spent 20 more minutes in the overworld with nothing, holding a server slot.
    let onDeath: (() => void) | null = null;
    const watchBody = (nb: Bot) => {
      stopReflexes = installReflexGuard(nb, (e) => runLog(`[reflex] ${e.reflex}: ${e.detail}`));
      const deathWatch = watchDeaths(nb);
      deathWatch.on('death', (d) => {
        runLog(`[death] at ${d.pos.x} ${d.pos.y} ${d.pos.z} holding ${Object.keys(d.items).length} kinds of item`);
        onDeath?.();
      });
      deathWatch.on('respawn', (d) => runLog(`[death] respawned at ${d.respawnAt ? `${d.respawnAt.x} ${d.respawnAt.y} ${d.respawnAt.z}` : '?'}${d.cause ? `; cause: ${d.cause}` : ''}`));
    };
    const reflexBot = bot;
    watchBody(reflexBot);

    // A checkpoint world keeps the game rules of the run it was saved from (end_arrival kept doMobSpawning false, so
    // three dragon fights ran without mobs while the scenario said otherwise). Back to the defaults first; the
    // scenario's setup sets what it changes.
    if (checkpoint) {
      for (const [rule, value] of Object.entries(DEFAULT_RULES)) {
        const out = await running.rcon.command(`gamerule ${rule} ${value}`);
        runLog(`[setup] checkpoint start: gamerule ${rule} ${value} -> ${out.trim()}`);
      }
    }
    for (const cmd of spec.setup ?? []) {
      const out = await running.rcon.command(cmd);
      runLog(`[setup] ${cmd} -> ${out.trim()}`);
    }
    // The rules the measured part runs under, for the verdict.
    for (const rule of Object.keys(DEFAULT_RULES)) {
      const m = (await running.rcon.command(`gamerule ${rule}`)).match(/set to:\s*(\S+)/i);
      if (m) gameRules[rule] = m[1];
    }
    if (owner && spec.owner?.spawn) {
      const [x, y, z] = spec.owner.spawn;
      const out = await running.rcon.command(`tp ${ownerName} ${x} ${y} ${z}`);
      runLog(`[setup] tp ${ownerName} ${x} ${y} ${z} -> ${out.trim()}`);
    }
    if (spec.setup?.length || spec.owner?.spawn) await bot.waitForTicks(20);

    const timelinePath = path.join(runDir, 'timeline.ndjson');
    setTimelineSink((entry) => {
      fs.appendFileSync(timelinePath, `${JSON.stringify(entry)}\n`);
    });
    const session = new OracleSession({
      rcon: running.rcon,
      logPath: running.logPath,
      worldDir: running.worldDir,
      bot: botName,
      owners: ownerName ? [ownerName] : [],
      expect: spec.expect,
      timelinePath,
    });
    await session.begin();

    // Places memory: fresh per run (in the run folder), fed from the loaded chunks every few seconds.
    const placesFile = path.join(runDir, 'places.json');
    let places = new PlacesMemory(placesFile);
    setActivePlaces(places);
    stopPlaces = startPlacesScan(reflexBot, places, { log: runLog });
    const wantMicro = Boolean(opts.saveMicroCheckpoints || process.env.AICRAFT_MICRO_CHECKPOINTS === '1');
    if (wantMicro && spec.seed) {
      microRecorder = new MicroCheckpointRecorder({
        seed: spec.seed,
        runId,
        worldDir: running.worldDir,
        placesFile,
        rcon: running.rcon,
        log: runLog,
      });
    }

    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(new Error('time limit')), spec.timeoutSec * 1000);
    let watchdogAbortedReason: string | null = null;
    if (process.env.AICRAFT_DISABLE_HEARTBEAT_WATCHDOG !== '1') {
      const logFilePath = path.join(runDir, `${spec.kind}.log`);
      const timelinePath = path.join(runDir, 'timeline.ndjson');
      stopWatchdog = startHeartbeatWatchdog({
        runDir,
        logFilePath,
        timelinePath,
        getBot: () => bot,
        onTrigger: (dump, dumpPath) => {
          if (abort.signal.aborted) return;
          watchdogAbortedReason = `watchdog (${dump.triggerType}): ${dump.reason}`;
          runLog(`[watchdog] ABORT ${dump.triggerType}: ${dump.reason}; dump written to ${dumpPath}`);
          abort.abort(new Error(watchdogAbortedReason));
        },
      });
    }
    if (spec.expect?.maxDeaths === 0 && process.env.AICRAFT_RUN_ON_AFTER_DEATH !== '1') {
      onDeath = () => {
        if (abort.signal.aborted) return;
        runLog('[harness] the bot died and this run allows no deaths: stopping it now');
        // Give the death message and respawn a moment to reach the oracle before the body is cancelled.
        setTimeout(() => abort.abort(new Error('died; the run allows no deaths')), 3000);
      };
    }

    // Reconnect: a dropped bot is connected again with everything that watches it, and the body is told.
    const botListeners: Array<(b: Bot | null, info: { restart: boolean }) => void | Promise<void>> = [];
    let reconnects = 0;
    let restarting = false;
    const onEnd = (old: Bot) =>
      old.once('end', (reason: string) => {
        // polling is false once the body has finished: the run is ending, not dropping. A restart reconnects itself.
        if (restarting || !spec.reconnect || abort.signal.aborted || !polling || bot !== old) return;
        runLog(`[connection] the bot was disconnected (${reason}); reconnecting`);
        stopReflexes?.();
        stopPlaces?.();
        stopWatchingDeaths(old);
        for (const fn of botListeners) void fn(null, { restart: false });
        void (async () => {
          for (let attempt = 1; attempt <= 6 && !abort.signal.aborted; attempt++) {
            await new Promise((r) => setTimeout(r, 5000));
            try {
              const nb = await connectBot(server.port, botName);
              bot = nb;
              reconnects++;
              installPacketTrace(nb, path.join(runDir, `packets-${reconnects}.ndjson`));
              watchBody(nb);
              stopPlaces = startPlacesScan(nb, places, { log: runLog });
              runLog(`[connection] reconnected (attempt ${attempt})`);
              onEnd(nb);
              for (const fn of botListeners) void fn(nb, { restart: false });
              return;
            } catch (err) {
              runLog(`[connection] reconnect attempt ${attempt} failed: ${(err as Error).message}`);
            }
          }
        })();
      });
    onEnd(bot);

    // Restart: what a process restart does to the bot. Everything it remembers is saved, the bot quits, and a new one
    // joins with new objects built from the files (places, and through the body the companion's queue), never the old ones.
    const restartBot = async (why: string): Promise<Bot> => {
      restarting = true;
      try {
        const old = bot!;
        runLog(`[restart] ${why}: saving memory and quitting`);
        stopPlaces?.();
        places.save();
        stopReflexes?.();
        stopWatchingDeaths(old);
        for (const fn of botListeners) await fn(null, { restart: true });
        await new Promise<void>((r) => {
          old.once('end', () => r());
          old.quit();
          setTimeout(r, 5000);
        });
        places = new PlacesMemory(placesFile);
        setActivePlaces(places);
        const nb = await connectBot(server.port, botName);
        bot = nb;
        reconnects++;
        installPacketTrace(nb, path.join(runDir, `packets-${reconnects}.ndjson`));
        watchBody(nb);
        stopPlaces = startPlacesScan(nb, places, { log: runLog });
        onEnd(nb);
        runLog(`[restart] joined again; loaded ${placesCount(places)} places from disk`);
        for (const fn of botListeners) await fn(nb, { restart: true });
        return nb;
      } finally {
        restarting = false;
      }
    };

    const eventTimers = validateEvents(spec.events).map((ev) =>
      setTimeout(() => {
        if (ev.restart) {
          restartBot(`event at t=${ev.at}s`).catch((err) => runLog(`[restart] failed: ${(err as Error).message}`));
          return;
        }
        // A helping command not marked as the test's own input is left undeclared, so the judge counts it as an assist.
        if (!HELPING_COMMAND.test(ev.command) || ev.testInput) session.declareEvent(ev.command);
        running!.rcon
          .command(ev.command)
          .then((r) => runLog(`[event] t=${ev.at}s ${ev.command} -> ${r.trim()}`))
          .catch((err) => runLog(`[event] t=${ev.at}s ${ev.command} failed: ${(err as Error).message}`));
      }, ev.at * 1000)
    );
    let polling = true;
    const poller = (async () => {
      while (polling) {
        try {
          const live = await session.poll();
          if (microRecorder) await microRecorder.check(live.snapshot);
        } catch {
          // A failed poll is recorded by finish(); keep going.
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();

    const b = bot;
    let out: BodyOutput;
    const onBotChange = (fn: (nb: Bot | null, info: { restart: boolean }) => void | Promise<void>) => botListeners.push(fn);
    // The owner's script runs alongside the body. It is waited for afterwards, so a bot that stops early (for
    // example one that quits following) is still judged over the whole script.
    const ownerRun = owner && spec.owner?.script?.length ? owner.run(spec.owner.script, abort.signal, runLog) : Promise.resolve();
    try {
      // Past the time limit the body is cancelled; one stuck on an await that never resolves (a dig or block placement
      // waiting on an update) ran on 20 minutes over, holding its slot. A minute after the limit, judge without it.
      let overrun: NodeJS.Timeout | undefined;
      const hardStop = new Promise<BodyOutput>((resolve) => {
        abort.signal.addEventListener('abort', () => {
          const graceMs = watchdogAbortedReason ? 15_000 : HARD_STOP_GRACE_MS;
          overrun = setTimeout(() => {
            if (watchdogAbortedReason) {
              runLog(`[watchdog] run did not stop within ${graceMs / 1000} s of abort; forcing shutdown to release slot`);
              resolve({ endReason: watchdogAbortedReason, unfinished: watchdogAbortedReason });
            } else {
              runLog(`[harness] the run did not stop within ${HARD_STOP_GRACE_MS / 1000} s of its time limit; judging it as it stands`);
              resolve({ endReason: 'time limit: the run did not stop when cancelled', unfinished: 'the run hung past its time limit' });
            }
          }, graceMs);
        }, { once: true });
      });
      out = await Promise.race([body({ bot: b, signal: abort.signal, log: runLog, runDir, onBotChange, restartBot }), hardStop]);
      clearTimeout(overrun);
      await ownerRun;
    } finally {
      stopWatchdog?.();
      stopWatchdog = null;
      clearTimeout(deadline);
      for (const t of eventTimers) clearTimeout(t);
      polling = false;
      await poller;
    }
    summary = out.summaryMarkdown ?? '';
    // Let the last pickups land before the final read; a bot that died or disconnected must not turn a FAIL into an ERROR.
    await Promise.race([bot.waitForTicks(20).catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
    verdict = failUnfinished(await session.finish(out.endReason), out.unfinished);
  } catch (err) {
    const message = (err as Error).message;
    log(`[${spec.kind}] error: ${message}`);
    verdict = errorVerdict(message);
  } finally {
    setTimelineSink(null);
    stopWatchdog?.();
    stopReflexes?.();
    if (bot) stopWatchingDeaths(bot);
    stopPlaces?.();
    setActivePlaces(null);
    owner?.quit();
    bot?.quit();
    await new Promise((r) => setTimeout(r, 1000));
    if (running) {
      if (fs.existsSync(running.logPath)) fs.copyFileSync(running.logPath, path.join(runDir, 'server.log'));
      await running.stop();
    }
    stopStallWatch();
    fileLog.end();
  }

  // Every verdict says which world it judged, so a run folder alone tells the seed (plan runs had no record of it).
  verdict.seed = spec.seed ?? 'random';
  if (Object.keys(gameRules).length) (verdict as any).gameRules = gameRules;
  Object.assign(verdict, codeVersion());
  if (opts.saveCheckpoint) {
    if (fastNight) {
      log(`[${spec.kind}] not saving official checkpoint ${opts.saveCheckpoint}: --fast-night was enabled (non-acceptance)`);
    } else {
      const why = refuseToSave(verdict) ?? (spec.seed ? null : 'the run has no seed');
      if (why) log(`[${spec.kind}] not saving checkpoint ${opts.saveCheckpoint}: ${why}`);
      else {
        try {
          const dir = writeCheckpoint({ worldDir: server.worldDir(runId), placesFile: path.join(runDir, 'places.json'), manifest: manifestFromRun(opts.saveCheckpoint, spec.seed!, runId, verdict) });
          log(`[${spec.kind}] saved checkpoint ${dir}`);
        } catch (err) {
          log(`[${spec.kind}] could not save checkpoint ${opts.saveCheckpoint}: ${(err as Error).message}`);
        }
      }
    }
  }
  fs.writeFileSync(path.join(runDir, 'verdict.json'), JSON.stringify(verdict, null, 2));
  fs.writeFileSync(path.join(runDir, 'verdict.md'), formatVerdictMarkdown(`${spec.kind} ${spec.id}`, runId, verdict) + summary + '\n');
  log(`[${spec.kind}] ${verdict.status}: ${verdict.reason}`);
  log(`[${spec.kind}] run folder: ${runDir}`);
  return { runId, runDir, verdict };
}
