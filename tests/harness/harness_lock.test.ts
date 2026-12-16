import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { autoMaxSlots, chooseSlot, claimSlot, lockLive, readLock, slotConfigFromEnv, slotDir, slotPorts, SlotConfig, LockInfo } from '../../src/harness/slots';

let root: string;
const cfg = (over: Partial<SlotConfig> = {}): SlotConfig => ({ root, maxSlots: 3, minFreeMb: 1024, serverMb: 2560, staleMs: 120000, ...over });
const writeLock = (n: number, info: Partial<LockInfo>) => {
  fs.mkdirSync(slotDir(root, n), { recursive: true });
  fs.writeFileSync(path.join(slotDir(root, n), '.harness.lock'), JSON.stringify({ pid: 1, startedAt: 0, heartbeatAt: 0, cmd: 'x', ...info }));
};
const NOW = 1_000_000_000;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-'));
});

describe('slot layout', () => {
  it('gives each slot its own folder and ports', () => {
    expect(slotDir(root, 0)).toBe(path.join(root, 'server'));
    expect(slotDir(root, 2)).toBe(path.join(root, 'server-2'));
    expect(slotPorts(0)).toEqual({ port: 25565, rconPort: 25575 });
    expect(slotPorts(1)).toEqual({ port: 25585, rconPort: 25595 });
    // No slot's game port is another slot's RCON port.
    const ports = [0, 1, 2, 3].flatMap((n) => Object.values(slotPorts(n)));
    expect(new Set(ports).size).toBe(ports.length);
  });
});

describe('lock liveness', () => {
  it('a dead holder or a stale heartbeat does not hold the slot', () => {
    const info = { pid: 5, startedAt: NOW - 1000, heartbeatAt: NOW - 1000, cmd: '' };
    expect(lockLive(info, NOW, 120000, () => true)).toBe(true);
    expect(lockLive(info, NOW, 120000, () => false)).toBe(false);
    expect(lockLive({ ...info, heartbeatAt: NOW - 200000 }, NOW, 120000, () => true)).toBe(false);
  });

  it('reads the old bare-pid format', () => {
    fs.mkdirSync(slotDir(root, 0), { recursive: true });
    fs.writeFileSync(path.join(slotDir(root, 0), '.harness.lock'), '4242');
    expect(readLock(path.join(slotDir(root, 0), '.harness.lock'))).toMatchObject({ pid: 4242, heartbeatAt: 0 });
  });

  it('counts a lock caught mid-rewrite (empty or cut short) as held while fresh', () => {
    fs.mkdirSync(slotDir(root, 0), { recursive: true });
    const file = path.join(slotDir(root, 0), '.harness.lock');
    for (const text of ['', '{"pid": 42, "startedAt"']) {
      fs.writeFileSync(file, text);
      const info = readLock(file)!;
      expect(info.unreadable).toBe(true);
      expect(lockLive(info, Date.now(), 120000, () => false)).toBe(true);
      expect(lockLive(info, Date.now() + 200000, 120000, () => false)).toBe(false);
    }
    fs.rmSync(file);
    expect(readLock(file)).toBeNull();
  });
});

describe('chooseSlot', () => {
  const c = cfg();
  it('takes slot 0 whenever it is free, whatever the memory', () => {
    expect(chooseSlot([null, null, null], [false, false, false], 100, c, NOW)).toBe(0);
  });
  it('takes a higher slot only with memory for one more server', () => {
    const old = { pid: 1, startedAt: NOW - 600000, heartbeatAt: NOW, cmd: '' };
    expect(chooseSlot([old, null, null], [true, false, false], 4000, c, NOW)).toBe(1);
    expect(chooseSlot([old, null, null], [true, false, false], 3000, c, NOW)).toBeNull();
  });
  it('counts a server that just started as still growing', () => {
    const young = { pid: 1, startedAt: NOW - 10000, heartbeatAt: NOW, cmd: '' };
    // 6000 MB free looks like room for one more, but the young server will take ~2.5 GB of it.
    expect(chooseSlot([young, null, null], [true, false, false], 6000, c, NOW)).toBeNull();
    expect(chooseSlot([young, null, null], [true, false, false], 7000, c, NOW)).toBe(1);
  });
  it('never goes past maxSlots', () => {
    const old = { pid: 1, startedAt: 0, heartbeatAt: NOW, cmd: '' };
    expect(chooseSlot([old], [true], 99999, cfg({ maxSlots: 1 }), NOW)).toBeNull();
  });
  it('scales default maxSlots with host memory above the old 3-slot cap', () => {
    expect(autoMaxSlots(32768, 1800, 1024)).toBe(17);
    expect(autoMaxSlots(16000, 1800, 1024)).toBe(8);
    expect(autoMaxSlots(4096, 2560, 1024)).toBe(3);
    const prev = process.env.HARNESS_MAX_SLOTS;
    delete process.env.HARNESS_MAX_SLOTS;
    try {
      expect(slotConfigFromEnv(root, 32768).maxSlots).toBe(12);
    } finally {
      if (prev !== undefined) process.env.HARNESS_MAX_SLOTS = prev;
    }
  });
});

describe('claimSlot', () => {
  const deps = (over: Record<string, unknown> = {}) => ({ now: () => NOW, freeMb: () => 99999, alive: () => true, sleep: async () => undefined, pid: 777, ...over });

  it('takes a free slot, writes a JSON lock, and release removes it', async () => {
    const c = await claimSlot(cfg(), { waitMs: 1000 }, deps());
    expect(c.slot).toBe(0);
    const lock = readLock(path.join(c.dir, '.harness.lock'))!;
    expect(lock).toMatchObject({ pid: 777, heartbeatAt: NOW });
    c.release();
    expect(fs.existsSync(path.join(c.dir, '.harness.lock'))).toBe(false);
    expect(fs.readdirSync(path.join(root, '.harness-queue'))).toEqual([]);
  });

  it('takes over a slot whose holder is alive but stopped its heartbeat', async () => {
    writeLock(0, { pid: 4242, startedAt: NOW - 900000, heartbeatAt: NOW - 200000 });
    const lines: string[] = [];
    const c = await claimSlot(cfg({ maxSlots: 1 }), { waitMs: 1000, log: (l) => lines.push(l) }, deps());
    expect(c.slot).toBe(0);
    expect(lines.join('\n')).toMatch(/took over slot 0 from pid 4242/);
    c.release();
  });

  it('takes over a slot whose holder died (old-format lock)', async () => {
    fs.mkdirSync(slotDir(root, 0), { recursive: true });
    fs.writeFileSync(path.join(slotDir(root, 0), '.harness.lock'), '4242');
    const c = await claimSlot(cfg({ maxSlots: 1 }), { waitMs: 1000 }, deps({ alive: (p: number) => p !== 4242 }));
    expect(c.slot).toBe(0);
    c.release();
  });

  it('uses slot 1 next to a live slot 0 when memory allows, and waits when it does not', async () => {
    writeLock(0, { pid: 4242, startedAt: NOW - 600000, heartbeatAt: NOW });
    const c = await claimSlot(cfg(), { waitMs: 1000 }, deps({ freeMb: () => 8000 }));
    expect(c).toMatchObject({ slot: 1, port: 25585, rconPort: 25595 });
    c.release();
    await expect(claimSlot(cfg(), { waitMs: 0 }, deps({ freeMb: () => 2000 }))).rejects.toThrow(/No harness slot came free/);
  });

  it('serves waiters in ticket order', async () => {
    // An older live ticket (pid 111) is ahead; this run must wait until it is gone.
    const queue = path.join(root, '.harness-queue');
    fs.mkdirSync(queue, { recursive: true });
    const older = path.join(queue, `${String(NOW - 5000).padStart(15, '0')}-111`);
    fs.writeFileSync(older, '');
    let waited = 0;
    const c = await claimSlot(cfg(), { waitMs: 60000 }, deps({
      sleep: async () => {
        waited++;
        fs.rmSync(older, { force: true });
      },
    }));
    expect(waited).toBe(1);
    expect(c.slot).toBe(0);
    c.release();
  });

  it('drops a queued ticket whose process has died', async () => {
    const queue = path.join(root, '.harness-queue');
    fs.mkdirSync(queue, { recursive: true });
    fs.writeFileSync(path.join(queue, `${String(NOW - 5000).padStart(15, '0')}-111`), '');
    const c = await claimSlot(cfg(), { waitMs: 1000 }, deps({ alive: (p: number) => p !== 111 }));
    expect(c.slot).toBe(0);
    c.release();
  });
});

describe('run folders', () => {
  it('two runs started in the same second get separate folders', async () => {
    const { claimRunDir } = await import('../../src/harness/judged_run');
    const a = claimRunDir(root, 'brain_20261202_130156_guard_night');
    const b = claimRunDir(root, 'brain_20261202_130156_guard_night');
    const c = claimRunDir(root, 'brain_20261202_130156_guard_night');
    expect([a.runId, b.runId, c.runId]).toEqual(['brain_20261202_130156_guard_night', 'brain_20261202_130156_guard_night-2', 'brain_20261202_130156_guard_night-3']);
    expect(new Set([a.runDir, b.runDir, c.runDir]).size).toBe(3);
  });
});
