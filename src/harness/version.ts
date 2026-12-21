import { execSync } from 'child_process';

export interface CodeVersion {
  commit?: string;
  dirty?: boolean;
}

let cached: CodeVersion | null = null;

/**
 * The commit the code came from, read once per process (a run's code is loaded at start, so later commits do not
 * apply to it), and whether tracked files differed from it. A result can then be tied to the code that produced it.
 */
export function codeVersion(): CodeVersion {
  if (cached) return cached;
  try {
    const commit = execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dirty = execSync('git status --porcelain --untracked-files=no', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
    cached = { commit, dirty };
  } catch {
    cached = {};
  }
  return cached;
}

/** Reads the current HEAD without caching, used by CLI status tools to compare running slots against current HEAD. */
export function currentRepoVersion(): CodeVersion {
  try {
    const commit = execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dirty = execSync('git status --porcelain --untracked-files=no', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return {};
  }
}

export function formatCodeVersion(v: CodeVersion): string {
  const sha = v.commit ?? 'unknown';
  const dirty = v.dirty === undefined ? 'unknown' : String(v.dirty);
  return `commit=${sha} dirty=${dirty}`;
}
