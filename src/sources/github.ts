import { spawn } from 'node:child_process';
import type { Trigger } from '../core/model.ts';
import type { Source } from './source.ts';

/** Hidden in every comment the agent posts, so it recognizes and drops its own messages. */
export const MARKER = '<!-- agent-batman -->';

export interface GitHubOptions {
  repo: string;
  mention: string;
}

interface User {
  login: string;
  type?: string;
}

/** The fields this Source reads from GitHub's issue and issue-comment objects. */
export interface GitHubItem {
  id: number;
  body?: string | null;
  user: User | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  /** Issues and pull requests. */
  number?: number;
  title?: string;
  /** Comments. */
  issue_url?: string;
}

function mentions(text: string, mention: string): boolean {
  const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w@/])${escaped}(?![\\w-])`, 'i').test(text);
}

/**
 * Translate one issue, pull request or comment into a Trigger. Returns null for
 * what never enters the domain: the agent's own comments, and anything created
 * before `since` (an old item that was merely edited).
 */
export function toTrigger(item: GitHubItem, options: GitHubOptions, since: string): Trigger | null {
  const body = item.body ?? '';
  if (!item.user || body.includes(MARKER) || item.created_at < since) return null;
  const isComment = item.issue_url !== undefined;
  const number = isComment ? Number(item.issue_url?.split('/').pop()) : item.number;
  if (!number) return null;
  const text = isComment ? body : `${item.title ?? ''}\n\n${body}`.trim();
  return {
    id: `github:${isComment ? 'comment' : 'issue'}:${item.id}`,
    source: 'github',
    thread: `${options.repo}#${number}`,
    actor: { id: item.user.login, bot: item.user.type === 'Bot' || item.user.login.endsWith('[bot]') },
    addressed: mentions(body, options.mention) ? 'mention' : null,
    text,
    at: item.created_at,
    url: item.html_url,
  };
}

type Run = (args: string[], stdin?: string) => Promise<string>;

/** Run the GitHub CLI with an argument vector; nothing passes through a shell. */
const gh: Run = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`gh ${args[0]} failed: ${err.trim()}`))));
    child.stdin.end(stdin ?? '');
  });

/**
 * One repository's issues, pull requests and their comments, read by polling
 * through the `gh` CLI under whatever account it is logged in as.
 */
export class GitHubSource implements Source {
  name = 'github';
  interval: number;
  private options: GitHubOptions;
  private run: Run;

  constructor(options: GitHubOptions, interval = 30, run: Run = gh) {
    this.options = options;
    this.interval = interval;
    this.run = run;
  }

  async poll(cursor: string | undefined): Promise<{ triggers: Trigger[]; cursor: string }> {
    // First start: begin from now, so history is never replayed as new requests.
    if (!cursor) return { triggers: [], cursor: new Date().toISOString() };
    const query = `since=${encodeURIComponent(cursor)}&sort=updated&direction=asc&per_page=100`;
    const base = `repos/${this.options.repo}/issues`;
    const pages = await Promise.all(
      [`${base}?state=all&${query}`, `${base}/comments?${query}`].map(async (path) =>
        (JSON.parse(await this.run(['api', '--paginate', '--slurp', path])) as GitHubItem[][]).flat(),
      ),
    );
    const items = pages.flat();
    const triggers = items
      .map((item) => toTrigger(item, this.options, cursor))
      .filter((trigger) => trigger !== null)
      .sort((a, b) => a.at.localeCompare(b.at));
    const latest = items.reduce((max, item) => (item.updated_at > max ? item.updated_at : max), cursor);
    return { triggers, cursor: latest };
  }

  async reply(thread: string, text: string): Promise<void> {
    const number = thread.split('#').pop() ?? '';
    await this.run(['issue', 'comment', number, '--repo', this.options.repo, '--body-file', '-'], `${text}\n\n${MARKER}`);
  }
}
