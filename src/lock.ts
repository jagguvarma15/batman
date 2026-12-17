import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const lockPath = (stateDir: string) => join(stateDir, 'runtime.pid');

/** The process working on this state directory, if one is alive. */
export function runningPid(stateDir: string): number | undefined {
  const path = lockPath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    // 0 names this process's own group, which is always alive.
    if (!(pid > 0)) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

/** Two agents on one state directory would both answer every request. Returns the way to let go. */
export function lock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const pid = runningPid(stateDir);
  if (pid !== undefined) throw new Error(`stoXastic is already running here (pid ${pid}).`);
  const path = lockPath(stateDir);
  writeFileSync(path, String(process.pid));
  return () => rmSync(path, { force: true });
}
