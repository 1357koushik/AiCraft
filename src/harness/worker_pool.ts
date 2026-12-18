import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import { autoMaxSlots } from './slots.js';

export const DEFAULT_PARALLEL_SERVER_MB = 1800;

/**
 * Resolves effective worker concurrency from `--parallel` (`undefined` -> 1, `'auto'` -> RAM-scaled slot cap).
 */
export function resolveParallelism(
  mode: 'auto' | number | undefined,
  totalTasks: number,
  totalMb = os.totalmem() / 1048576,
  serverMb = Number(process.env.HARNESS_SERVER_MB ?? DEFAULT_PARALLEL_SERVER_MB),
  minFreeMb = Number(process.env.HARNESS_MIN_FREE_MB ?? 1024),
): number {
  if (totalTasks <= 1 || mode === undefined) return 1;
  const target = mode === 'auto' ? autoMaxSlots(totalMb, serverMb, minFreeMb) : mode;
  return Math.max(1, Math.min(totalTasks, Math.floor(target)));
}

export interface PoolOutcome<R> {
  results: Array<R | undefined>;
  stoppedEarly: boolean;
  skipped: number;
}

/**
 * Runs up to `concurrency` async jobs in flight, stopping dispatch of queued items on the first failure when `bail` is set.
 */
export async function runWorkerPool<T, R>(
  items: readonly T[],
  concurrency: number,
  opts: {
    bail?: boolean;
    isPass: (result: R) => boolean;
    onResult?: (item: T, result: R, index: number) => void | Promise<void>;
  },
  worker: (item: T, index: number) => Promise<R>,
): Promise<PoolOutcome<R>> {
  const results: Array<R | undefined> = new Array(items.length).fill(undefined);
  if (items.length === 0) return { results, stoppedEarly: false, skipped: 0 };

  let nextIdx = 0;
  let stoppedEarly = false;
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency)));

  const runNext = async (): Promise<void> => {
    for (;;) {
      if (stoppedEarly) return;
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      const res = await worker(item, idx);
      results[idx] = res;
      if (opts.onResult) await opts.onResult(item, res, idx);
      if (opts.bail && !opts.isPass(res)) {
        stoppedEarly = true;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runNext()));
  const skipped = results.filter((r) => r === undefined).length;
  return { results, stoppedEarly, skipped };
}

/**
 * Spawns an isolated `tsx` child process directly through `node` (no npm/npx wrapper overhead).
 */
export function spawnTsxWorker(
  scriptRelPath: string,
  args: string[],
  opts: { label?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
    const scriptPath = path.resolve(scriptRelPath);
    const child = spawn(process.execPath, [tsxCli, scriptPath, ...args], {
      env: {
        ...process.env,
        HARNESS_SERVER_MB: process.env.HARNESS_SERVER_MB ?? String(DEFAULT_PARALLEL_SERVER_MB),
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const prefix = opts.label ? `[${opts.label}] ` : '';
    const pipeLines = (stream: NodeJS.ReadableStream | null, target: NodeJS.WriteStream) => {
      if (!stream) return;
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          target.write(`${prefix}${buf.slice(0, nl + 1)}`);
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
      });
      stream.on('end', () => {
        if (buf.length > 0) target.write(`${prefix}${buf}\n`);
      });
    };
    pipeLines(child.stdout, process.stdout);
    pipeLines(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
}
