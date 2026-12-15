import type { PullRequest, Trigger } from '../core/model.ts';
import { run } from '../process.ts';
import type { Poll, Source } from './source.ts';

/** Hidden in every comment the agent posts, so it recognizes and drops its own messages. */
export const MARKER = '<!-- stoxastic -->';

/** The prefix of every branch the agent works on. */
export const BRANCH_PREFIX = 'stoxastic/';

export interface GitHubOptions {
  repo: string;
  mention: string;
}

interface User {
  login: string;
  type?: string;
}

/** The fields this Source reads from GitHub's issue, issue-comment and review-comment objects. */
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
  /** Comments on an issue or a pull request's conversation. */
  issue_url?: string;
  /** Comments on a line of a pull request's diff. */
  pull_request_url?: string;
}

/** What `gh pr view --json` returns for the fields this Source asks for. */
export interface PullRequestView {
  number: number;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefOid: string;
  mergedAt: string | null;
  closedAt: string | null;
  statusCheckRollup: Array<
    | { __typename: 'CheckRun'; name: string; status: string; conclusion: string | null }
    | { __typename: 'StatusContext'; context: string; state: string }
  >;
  reviews: Array<{ id: string; author: { login: string } | null; body: string; state: string; submittedAt: string }>;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isBot = (login: string, type?: string) => type === 'Bot' || login.endsWith('[bot]');

function mentions(text: string, mention: string): boolean {
  return new RegExp(`(^|[^\\w@/])${escape(mention)}(?![\\w-])`, 'i').test(text);
}

/**
 * Translate one issue, pull request or comment into a Trigger. Returns null for
 * what never enters the domain: the agent's own comments, and anything created
 * before `since` (an old item that was merely edited).
 */
export function toTrigger(item: GitHubItem, options: GitHubOptions, since: string): Trigger | null {
  const body = item.body ?? '';
  if (!item.user || body.includes(MARKER) || item.created_at < since) return null;
  const parent = item.issue_url ?? item.pull_request_url;
  const number = parent ? Number(parent.split('/').pop()) : item.number;
  if (!number) return null;
  const kind = item.pull_request_url ? 'review-comment' : item.issue_url ? 'comment' : 'issue';
  return {
    id: `github:${kind}:${item.id}`,
    source: 'github',
    thread: `${options.repo}#${number}`,
    actor: { id: item.user.login, bot: isBot(item.user.login, item.user.type) },
    addressed: mentions(body, options.mention) ? 'mention' : null,
    text: parent ? body : `${item.title ?? ''}\n\n${body}`.trim(),
    at: item.created_at,
    url: item.html_url,
  };
}

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/**
 * The Triggers a followed pull request's current state implies: one per
 * finished CI run on its head commit, one per review with something to say,
 * and one when it is merged or closed. Ids are derived from what happened, so
 * seeing the same state on the next poll changes nothing.
 */
export function pullRequestTriggers(view: PullRequestView, options: GitHubOptions): Trigger[] {
  const thread = `${options.repo}#${view.number}`;
  const at = new Date().toISOString();
  const system = { id: 'github', bot: true };
  const triggers: Trigger[] = [];

  const checks = view.statusCheckRollup.map((check) =>
    check.__typename === 'CheckRun'
      ? { name: check.name, done: check.status === 'COMPLETED', failed: FAILED.has(check.conclusion ?? '') }
      : { name: check.context, done: !['PENDING', 'EXPECTED'].includes(check.state), failed: FAILED.has(check.state) },
  );
  if (checks.length > 0 && checks.every((check) => check.done)) {
    const failed = checks.filter((check) => check.failed).map((check) => check.name);
    const conclusion = failed.length ? 'failure' : 'success';
    const sha = view.headRefOid;
    triggers.push({
      id: `github:ci:${view.number}:${sha}:${conclusion}`,
      source: 'github',
      thread,
      actor: system,
      addressed: null,
      text: failed.length
        ? `CI failed on ${sha.slice(0, 7)}: ${failed.join(', ')}. Read the logs with gh run view --log-failed.`
        : `CI passed on ${sha.slice(0, 7)}.`,
      at,
      url: view.url,
      event: { kind: 'ci', conclusion, sha },
    });
  }

  for (const review of view.reviews) {
    // A bare "commented" review is only the wrapper of line comments, which arrive on their own.
    if (!review.author || review.body.includes(MARKER) || (review.state === 'COMMENTED' && !review.body.trim())) continue;
    const verdict = review.state.toLowerCase().replace('_', ' ');
    triggers.push({
      id: `github:review:${review.id}`,
      source: 'github',
      thread,
      actor: { id: review.author.login, bot: isBot(review.author.login) },
      addressed: mentions(review.body, options.mention) ? 'mention' : null,
      text: `Review (${verdict}): ${review.body}`.trim(),
      at: review.submittedAt,
      url: view.url,
    });
  }

  if (view.state !== 'OPEN') {
    const kind = view.state === 'MERGED' ? 'merged' : 'closed';
    triggers.push({
      id: `github:${kind}:${view.number}:${view.mergedAt ?? view.closedAt}`,
      source: 'github',
      thread,
      actor: system,
      addressed: null,
      text: `Pull request #${view.number} was ${kind}.`,
      at,
      url: view.url,
      event: { kind },
    });
  }
  return triggers;
}

type Run = (args: string[], stdin?: string) => Promise<string>;

const gh: Run = (args, stdin) => run('gh', args, { stdin });

/**
 * One repository's issues, pull requests and their comments, read by polling
 * through the `gh` CLI under whatever account it is logged in as.
 */
export class GitHubSource implements Source {
  name = 'github';
  interval: number;
  private options: GitHubOptions;
  private run: Run;

  constructor(options: GitHubOptions, interval = 30, runner: Run = gh) {
    this.options = options;
    this.interval = interval;
    this.run = runner;
  }

  async poll(cursor: string | undefined, follow: string[] = []): Promise<Poll> {
    // First start: begin from now, so history is never replayed as new requests.
    if (!cursor) return { triggers: [], cursor: new Date().toISOString() };
    const query = `since=${encodeURIComponent(cursor)}&sort=updated&direction=asc&per_page=100`;
    const repo = `repos/${this.options.repo}`;
    const [items, pullRequests, views] = await Promise.all([
      Promise.all(
        [`${repo}/issues?state=all&${query}`, `${repo}/issues/comments?${query}`, `${repo}/pulls/comments?${query}`].map(async (path) =>
          (JSON.parse(await this.run(['api', '--paginate', '--slurp', path])) as GitHubItem[][]).flat(),
        ),
      ).then((pages) => pages.flat()),
      this.pullRequests(),
      Promise.all(this.followed(follow).map((number) => this.view(number))),
    ]);
    const triggers = [
      ...items.map((item) => toTrigger(item, this.options, cursor)).filter((trigger) => trigger !== null),
      ...views.flatMap((view) => pullRequestTriggers(view, this.options)),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const latest = items.reduce((max, item) => (item.updated_at > max ? item.updated_at : max), cursor);
    return { triggers, cursor: latest, pullRequests };
  }

  /** The pull request numbers among the followed threads that belong to this repository. */
  private followed(follow: string[]): number[] {
    const prefix = `${this.options.repo}#`;
    return [...new Set(follow.filter((thread) => thread.startsWith(prefix)).map((thread) => Number(thread.slice(prefix.length))))];
  }

  private async view(number: number): Promise<PullRequestView> {
    const fields = 'number,url,state,headRefOid,mergedAt,closedAt,statusCheckRollup,reviews';
    return JSON.parse(await this.run(['pr', 'view', String(number), '--repo', this.options.repo, '--json', fields])) as PullRequestView;
  }

  /** Recent pull requests opened from the agent's branches. */
  private async pullRequests(): Promise<Array<PullRequest & { branch: string }>> {
    const fields = 'number,headRefName,state,url';
    const list = JSON.parse(
      await this.run(['pr', 'list', '--repo', this.options.repo, '--state', 'all', '--limit', '100', '--json', fields]),
    ) as Array<{ number: number; headRefName: string; state: PullRequestView['state']; url: string }>;
    return list
      .filter((pr) => pr.headRefName.startsWith(BRANCH_PREFIX))
      .map((pr) => ({
        number: pr.number,
        branch: pr.headRefName,
        thread: `${this.options.repo}#${pr.number}`,
        state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
        url: pr.url,
      }));
  }

  async reply(thread: string, text: string): Promise<void> {
    const number = thread.split('#').pop() ?? '';
    await this.run(['issue', 'comment', number, '--repo', this.options.repo, '--body-file', '-'], `${text}\n\n${MARKER}`);
  }

  /** Take the branch's pull request out of draft. One that is already out of draft stays as it is. */
  async promote(branch: string): Promise<boolean> {
    try {
      await this.run(['pr', 'ready', branch, '--repo', this.options.repo]);
      return true;
    } catch (error) {
      if (/no pull requests found/i.test(error instanceof Error ? error.message : String(error))) return false;
      throw error;
    }
  }
}
