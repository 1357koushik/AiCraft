import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Server slots for judged runs, so several runs can go at once when there is memory for another server.
 *
 * Slot n has its own instance folder (runtime/server for slot 0, runtime/server-<n> after that) and its own ports
 * (game 25565 + 20n, RCON 25575 + 20n). A run holds a slot through a JSON lock file in the slot folder whose heartbeat
 * it rewrites every 10 s; a lock whose holder is dead, or whose heartbeat is older than the stale limit, is taken over.
 * Waiting runs queue first in, first out with a ticket each in runtime/.harness-queue: only the oldest live ticket may
 * claim a slot. Slot 0 is always allowed; a higher slot only when free memory covers one more server, counting servers
 * that started in the last 90 s as not yet grown to their full size.
 *
 * Bot code keeps per-process state (one body, one places memory), so each run must be its own process.
 */

export interface LockInfo {
  pid: number;
  startedAt: number;
  heartbeatAt: number;
  cmd: string;
  /** Git commit SHA running in this slot when claimed. */
  commit?: string;
  /** Whether tracked files differed from HEAD when claimed. */
  dirty?: boolean;
  /** The file exists but could not be read whole: its holder was rewriting it. Counts as held while fresh. */
  unreadable?: true;
}

export interface SlotConfig {
  /** Folder holding the slot folders and the queue: runtime/. */
  root: string;
  maxSlots: number;
  /** Memory that must stay free after one more server, in MB. */
  minFreeMb: number;
  /** What one more server is counted as while it grows (it runs with -Xmx2G), in MB. */
  serverMb: number;
  /** A heartbeat older than this means the holder is hung. */
  staleMs: number;
}

export const HEARTBEAT_MS = 10000;
/** A server this young has not reached its full memory yet. */
const YOUNG_MS = 90000;

/** Scales default slot ceiling with host RAM so parallel runs fill all available memory rather than a fixed cap of 3. */
export function autoMaxSlots(totalMb: number, serverMb: number, minFreeMb: number): number {
  return Math.max(3, Math.floor(Math.max(0, totalMb - minFreeMb) / Math.max(512, serverMb)));
}

export function slotConfigFromEnv(root = path.join(process.cwd(), 'runtime'), totalMb = os.totalmem() / 1048576): SlotConfig {
  const minFreeMb = Number(process.env.HARNESS_MIN_FREE_MB ?? 1024);
  const serverMb = Number(process.env.HARNESS_SERVER_MB ?? 2560);
  const maxSlots = process.env.HARNESS_MAX_SLOTS ? Math.max(1, Number(process.env.HARNESS_MAX_SLOTS)) : autoMaxSlots(totalMb, serverMb, minFreeMb);
  return {
    root,
    maxSlots,
    minFreeMb,
    serverMb,
    staleMs: Number(process.env.HARNESS_LOCK_STALE_SEC ?? 120) * 1000,
  };
}

export function slotDir(root: string, n: number): string {
  return path.join(root, n === 0 ? 'server' : `server-${n}`);
}

export function slotPorts(n: number): { port: number; rconPort: number } {
  // A stride of 20 keeps one slot's game port off the next slot's RCON port.
  return { port: 25565 + 20 * n, rconPort: 25575 + 20 * n };
}

/**
 * The lock in a slot folder, or null when there is none. A lock from before this format (a bare pid) is read with no
 * heartbeat. A lock file that exists but is empty or cut short is the holder mid-rewrite (its heartbeat rewrites it every
 * 10 s): read as null, a queued run took a live slot and stopped the server under the run holding it.
 */
export function readLock(file: string): LockInfo | null {
  let text: string;
  const unreadable = (): LockInfo | null => {
    try {
      return { pid: -1, startedAt: 0, heartbeatAt: fs.statSync(file).mtimeMs, cmd: '(being written)', unreadable: true };
    } catch {
      return null;
    }
  };
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : unreadable();
  }
  if (/^\d+$/.test(text)) return { pid: Number(text), startedAt: 0, heartbeatAt: 0, cmd: '(old lock format)' };
  try {
    const j = JSON.parse(text);
    return typeof j.pid === 'number'
      ? {
          pid: j.pid,
          startedAt: j.startedAt ?? 0,
          heartbeatAt: j.heartbeatAt ?? 0,
          cmd: j.cmd ?? '',
          ...(typeof j.commit === 'string' ? { commit: j.commit } : {}),
          ...(typeof j.dirty === 'boolean' ? { dirty: j.dirty } : {}),
        }
      : unreadable();
  } catch {
    return unreadable();
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A lock counts while its holder is alive and its heartbeat is fresh. An old-format lock counts while its pid lives. */
export function lockLive(info: LockInfo | null, now: number, staleMs: number, alive: (pid: number) => boolean): boolean {
  if (!info) return false;
  if (info.unreadable) return now - info.heartbeatAt <= staleMs;
  if (!alive(info.pid)) return false;
  return info.heartbeatAt === 0 || now - info.heartbeatAt <= staleMs;
}

/**
 * The slot to take, or null to keep waiting. Slot 0 needs nothing but to be free; a higher slot also needs free memory
 * for one more server on top of the servers started in the last 90 s.
 */
export function chooseSlot(locks: Array<LockInfo | null>, live: boolean[], freeMb: number, cfg: SlotConfig, now: number): number | null {
  const young = locks.filter((l, i) => live[i] && l && now - l.startedAt < YOUNG_MS).length;
  for (let n = 0; n < cfg.maxSlots; n++) {
    if (live[n]) continue;
    if (n === 0) return 0;
    if (freeMb - (young + 1) * cfg.serverMb >= cfg.minFreeMb) return n;
    return null; // lower slots are busy and there is no memory for this one; higher ones need even more
  }
  return null;
}

/** Ticket files in the queue, oldest first; tickets whose process died or stopped refreshing are deleted. */
export function liveTickets(queueDir: string, now: number, staleMs: number, alive: (pid: number) => boolean): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(queueDir);
  } catch {
    return [];
  }
  const live: string[] = [];
  for (const name of names.sort()) {
    const m = name.match(/^\d+-(\d+)$/);
    const file = path.join(queueDir, name);
    let fresh = false;
    try {
      fresh = now - fs.statSync(file).mtimeMs <= staleMs;
    } catch {
      continue;
    }
    if (m && alive(Number(m[1])) && fresh) live.push(name);
    else fs.rmSync(file, { force: true });
  }
  return live;
}

export interface Claim {
  slot: number;
  dir: string;
  port: number;
  rconPort: number;
  release: () => void;
}

/**
 * Waits for a slot and takes it. `deps` exists for tests; normally the real clock, memory, process table and sleep.
 * Throws after `waitMs`.
 */
export async function claimSlot(
  cfg: SlotConfig,
  opts: { waitMs: number; log?: (line: string) => void; cmd?: string; commit?: string; dirty?: boolean },
  deps: { now?: () => number; freeMb?: () => number; alive?: (pid: number) => boolean; sleep?: (ms: number) => Promise<void>; pid?: number } = {}
): Promise<Claim> {
  const now = deps.now ?? (() => Date.now());
  const freeMb = deps.freeMb ?? (() => os.freemem() / 1048576);
  const alive = deps.alive ?? pidAlive;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pid = deps.pid ?? process.pid;
  const queueDir = path.join(cfg.root, '.harness-queue');
  fs.mkdirSync(queueDir, { recursive: true });
  const ticket = `${String(now()).padStart(15, '0')}-${pid}`;
  const ticketFile = path.join(queueDir, ticket);
  fs.writeFileSync(ticketFile, '');
  const start = now();
  let lastTouch = now();
  let announced = false;
  try {
    for (;;) {
      if (now() - lastTouch >= HEARTBEAT_MS) {
        const d = new Date(now());
        fs.utimesSync(ticketFile, d, d);
        lastTouch = now();
      }
      const t = now();
      const tickets = liveTickets(queueDir, t, cfg.staleMs, (p) => p === pid || alive(p));
      if (tickets[0] === ticket) {
        const lockFiles = Array.from({ length: cfg.maxSlots }, (_, n) => path.join(slotDir(cfg.root, n), '.harness.lock'));
        const locks = lockFiles.map(readLock);
        const live = locks.map((l) => lockLive(l, t, cfg.staleMs, (p) => p !== pid && alive(p)));
        const n = chooseSlot(locks, live, freeMb(), cfg, t);
        if (n !== null) {
          const dir = slotDir(cfg.root, n);
          fs.mkdirSync(dir, { recursive: true });
          const info: LockInfo = {
            pid,
            startedAt: t,
            heartbeatAt: t,
            cmd: opts.cmd ?? process.argv.slice(1).join(' '),
            ...(opts.commit !== undefined ? { commit: opts.commit } : {}),
            ...(opts.dirty !== undefined ? { dirty: opts.dirty } : {}),
          };
          fs.writeFileSync(lockFiles[n], JSON.stringify(info));
          if (locks[n] && !live[n]) opts.log?.(`[harness] took over slot ${n} from pid ${locks[n]!.pid} (dead or no heartbeat for ${Math.round((t - locks[n]!.heartbeatAt) / 1000)} s)`);
          fs.rmSync(ticketFile, { force: true });
          return { slot: n, dir, ...slotPorts(n), release: holdLock(lockFiles[n], info, now) };
        }
      }
      if (now() - start >= opts.waitMs) throw new Error(`No harness slot came free within ${Math.round(opts.waitMs / 60000)} min (${tickets.length} run(s) queued).`);
      if (!announced) {
        opts.log?.(`[harness] waiting for a free server slot (${tickets.length} queued, ${Math.round(freeMb())} MB free)...`);
        announced = true;
      }
      await sleep(2000);
    }
  } catch (err) {
    fs.rmSync(ticketFile, { force: true });
    throw err;
  }
}

/** Keeps the lock's heartbeat fresh until released; releasing twice is harmless. */
function holdLock(file: string, info: LockInfo, now: () => number): () => void {
  const timer = setInterval(() => {
    const current = readLock(file);
    if (current?.pid !== info.pid) return;
    info.heartbeatAt = now();
    try {
      fs.writeFileSync(file, JSON.stringify(info));
    } catch {
      // The folder may be gone at shutdown.
    }
  }, HEARTBEAT_MS);
  timer.unref();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    try {
      if (readLock(file)?.pid === info.pid) fs.rmSync(file, { force: true });
    } catch {
      // Already gone.
    }
  };
}
