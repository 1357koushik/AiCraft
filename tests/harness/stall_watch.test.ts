import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';

describe('stall watch', () => {
  it('catches a main thread that never turns, writes where it is stuck, and ends the process', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    const report = path.join(dir, 'stall.txt');
    const script = path.join(dir, 'spin.ts');
    const watch = path.resolve('src/harness/stall_watch.ts').replace(/\\/g, '/');
    fs.writeFileSync(
      script,
      `import { startStallWatch } from '${watch}';
startStallWatch(${JSON.stringify(report)}, 1500);
function spinForever() { let n = 0; for (;;) n++; }
setTimeout(spinForever, 200);
`,
    );
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 30000 });
    // Ended by the watcher, not by the 30 s test timeout.
    expect(r.error).toBeUndefined();
    expect(r.status === 0).toBe(false);
    const text = fs.readFileSync(report, 'utf8');
    expect(text).toMatch(/stopped turning/);
    expect(text).toMatch(/spinForever/);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 40000);
});
