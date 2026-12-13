import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { State } from '../core/model.ts';

/** One lesson a worker recorded about the repository. */
export interface Note {
  id: string;
  /** The ticket whose worker recorded it. */
  ticket: string;
  text: string;
  at: string;
  /** Set when a person kept it by hand. */
  kept?: boolean;
}

/**
 * What workers have asked to have remembered. A note is written down at once
 * and used later: see `live`.
 */
export class Notes {
  private path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'knowledge', 'notes.json');
  }

  all(): Note[] {
    if (!existsSync(this.path)) return [];
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Note[];
    } catch {
      return [];
    }
  }

  private write(notes: Note[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, `${JSON.stringify(notes, null, 2)}\n`);
    renameSync(`${this.path}.tmp`, this.path);
  }

  /** Record notes from a ticket's worker. The same words are not recorded twice. */
  add(ticket: string, texts: string[], at: string): Note[] {
    const notes = this.all();
    const added: Note[] = [];
    let next = Math.max(0, ...notes.map((note) => Number(note.id.slice(1)) || 0)) + 1;
    for (const text of texts.map((item) => item.trim()).filter(Boolean)) {
      if (notes.some((note) => note.text === text)) continue;
      const note = { id: `N${next++}`, ticket, text, at };
      notes.push(note);
      added.push(note);
    }
    if (added.length) this.write(notes);
    return added;
  }

  /** Keep a note by hand, so it is used whatever became of its ticket. */
  keep(id: string): boolean {
    const notes = this.all();
    const note = notes.find((candidate) => candidate.id === id);
    if (!note) return false;
    note.kept = true;
    this.write(notes);
    return true;
  }

  remove(id: string): boolean {
    const notes = this.all();
    if (!notes.some((note) => note.id === id)) return false;
    this.write(notes.filter((note) => note.id !== id));
    return true;
  }
}

/**
 * The notes later tickets are told. A note counts only once a person has
 * merged the work it came from, or kept it by hand. Until then it is one
 * worker's word, and what an issue or a file led that worker to write must
 * not become a standing instruction to every worker after it.
 */
export function live(notes: Note[], state: State): Note[] {
  return notes.filter((note) => note.kept || state.tickets[note.ticket]?.end?.reason === 'merged');
}

/** The most notes a turn is told, newest first. */
const MOST = 20;

export function noteFacts(notes: Note[]): string[] {
  if (notes.length === 0) return [];
  const recent = notes.slice(-MOST).reverse();
  return [`Lessons from earlier work on this repository, each from work a person merged:\n${recent.map((note) => `- ${note.text}`).join('\n')}`];
}

export function renderNotes(notes: Note[], state: State): string {
  if (notes.length === 0) return 'No notes yet. A worker records one with its remember tool.';
  const used = new Set(live(notes, state).map((note) => note.id));
  const status = (note: Note) => (note.kept ? 'kept by hand' : used.has(note.id) ? `in use (${note.ticket} was merged)` : `waiting for ${note.ticket} to be merged`);
  return notes.map((note) => `${note.id}  ${status(note)}\n    ${note.text}`).join('\n');
}
