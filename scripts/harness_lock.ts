/**
 * Shows who holds each harness server slot and who is queued.
 *
 *   npm run harness:lock                 # show slots and the queue
 *   npm run harness:lock -- --clear-stale  # also remove locks and tickets whose process died or stopped its heartbeat
 *
 * A live holder is never removed: stop that process first (it releases its slot when it exits).
 */
import fs from 'fs';
import path from 'path';
import { liveTickets, lockLive, pidAlive, readLock, slotConfigFromEnv, slotDir, slotPorts } from '../src/harness/slots.js';
import { currentRepoVersion, formatCodeVersion } from '../src/harness/version.js';

/** How long ago `at` was; old-format locks carry no times. */
const ago = (at: number, now: number) => (at <= 0 ? 'at an unknown time' : now - at < 120000 ? `${Math.round((now - at) / 1000)} s ago` : `${Math.round((now - at) / 60000)} min ago`);

function main(): void {
  const clear = process.argv.includes('--clear-stale');
  const cfg = slotConfigFromEnv();
  const now = Date.now();
  const head = currentRepoVersion();
  console.log(`HEAD: ${formatCodeVersion(head)}`);
  for (let n = 0; n < cfg.maxSlots; n++) {
    const file = path.join(slotDir(cfg.root, n), '.harness.lock');
    const lock = readLock(file);
    const { port, rconPort } = slotPorts(n);
    if (!lock) {
      console.log(`slot ${n} (port ${port}, RCON ${rconPort}): free`);
      continue;
    }
    const live = lockLive(lock, now, cfg.staleMs, pidAlive);
    const state = live ? 'held' : pidAlive(lock.pid) ? 'stale (no heartbeat)' : 'stale (process gone)';
    const slotSha = lock.commit ?? 'unknown';
    const staleRev = live && head.commit && lock.commit !== head.commit ? ' [STALE vs HEAD]' : '';
    const dirtyTag = lock.dirty === true ? ' (dirty)' : '';
    console.log(`slot ${n} (port ${port}, RCON ${rconPort}): ${state} by pid ${lock.pid}, commit=${slotSha}${dirtyTag}${staleRev}, started ${ago(lock.startedAt, now)}, heartbeat ${ago(lock.heartbeatAt, now)}`);
    if (lock.cmd) console.log(`  ${lock.cmd}`);
    if (!live && clear) {
      fs.rmSync(file, { force: true });
      console.log('  removed');
    }
  }
  const queueDir = path.join(cfg.root, '.harness-queue');
  // liveTickets deletes dead tickets as it reads, so only list them unless clearing.
  const names = fs.existsSync(queueDir) ? fs.readdirSync(queueDir).sort() : [];
  const live = clear ? liveTickets(queueDir, now, cfg.staleMs, pidAlive) : names;
  console.log(`queue: ${live.length ? live.map((t) => `pid ${t.split('-')[1]}`).join(', ') : 'empty'}${clear && names.length !== live.length ? ` (removed ${names.length - live.length} dead ticket(s))` : ''}`);
}

main();
