import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const changePath = (stateDir: string, ticketId: string) => join(stateDir, 'changes', `${ticketId}.patch`);

/**
 * Keep what a ticket's work has changed so far, as one diff, so it can be read
 * later without running git in a directory whose content is the worker's.
 */
export function saveChange(stateDir: string, ticketId: string, diff: string | undefined): void {
  const path = changePath(stateDir, ticketId);
  if (diff === undefined) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, diff);
}

/** The change as it was when the ticket's last turn ended. Undefined when there is none. */
export function loadChange(stateDir: string, ticketId: string): string | undefined {
  const path = changePath(stateDir, ticketId);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}
