import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { emptyState, type State } from './core/model.ts';

export function loadState(path: string): State {
  if (!existsSync(path)) return emptyState();
  return migrate(JSON.parse(readFileSync(path, 'utf8')));
}

/** Bring a state file written by an older version up to date. */
export function migrate(raw: { version: number; tickets: Record<string, Record<string, unknown>> }): State {
  if (raw.version === 1) {
    // Version 2: a ticket follows several threads, and has a branch and pull requests.
    for (const ticket of Object.values(raw.tickets)) {
      ticket.threads = [ticket.thread];
      delete ticket.thread;
      ticket.branch = `stoxastic/${ticket.name}`;
      ticket.prs = [];
    }
    raw.version = 2;
  }
  if (raw.version !== 2) throw new Error(`This state file is from a newer stoXastic (version ${raw.version}).`);
  return raw as unknown as State;
}

/** Write to a sibling file and rename, so a crash never leaves half a state file. */
export function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2));
  renameSync(temporary, path);
}
