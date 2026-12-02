import { Worker } from 'worker_threads';

/**
 * Catches a judged run whose main thread stops turning (a synchronous loop, or a loop of awaits that never gives the
 * timers a turn). Then nothing on that thread runs any more: not the run's time limit, not the harness slot's
 * heartbeat. obtain_diamond_armor on seed 42 sat like that for over three hours with no log line.
 *
 * A worker thread watches a counter the main thread bumps every second. When it has not moved for `stallMs`, the
 * worker attaches the inspector to the main thread, pauses it, writes the call stack to `reportPath`, and ends the
 * process so the run fails loudly and its slot comes free.
 */
export function startStallWatch(reportPath: string, stallMs = 20000): () => void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  const beat = setInterval(() => Atomics.add(shared, 0, 1), 1000);
  beat.unref?.();
  const source = `
const { workerData } = require('worker_threads');
const inspector = require('inspector');
const fs = require('fs');
const { shared, reportPath, stallMs } = workerData;
let last = Atomics.load(shared, 0);
let since = Date.now();
setInterval(() => {
  const now = Atomics.load(shared, 0);
  if (now !== last) { last = now; since = Date.now(); return; }
  if (Date.now() - since < stallMs) return;
  const session = new inspector.Session();
  session.connectToMainThread();
  const finish = (lines) => {
    fs.writeFileSync(reportPath, [
      'The main thread stopped turning for ' + Math.round((Date.now() - since) / 1000) + ' s; its call stack:',
      ...lines,
    ].join('\\n') + '\\n');
    // process.exit() in a worker ends only the worker; this ends the whole process.
    process.kill(process.pid, 'SIGKILL');
  };
  session.on('Debugger.paused', (m) => {
    const frames = (m.params.callFrames || []).slice(0, 25).map((f) =>
      '  at ' + (f.functionName || '(anonymous)') + ' ' + (f.url || '?') + ':' + (f.location.lineNumber + 1) + ':' + (f.location.columnNumber + 1));
    finish(frames);
  });
  session.post('Debugger.enable', () => session.post('Debugger.pause'));
  setTimeout(() => finish(['  (could not pause the main thread)']), 5000);
}, 1000);
`;
  const worker = new Worker(source, { eval: true, workerData: { shared, reportPath, stallMs } });
  worker.unref();
  return () => {
    clearInterval(beat);
    void worker.terminate();
  };
}
