# batman

A proactive coding agent. It listens where your team already talks, takes a request from someone allowed to ask, works on it alone in its own Claude session and git worktree, opens a pull request, follows its CI and review, and answers in the same conversation when there is a result. People merge; batman never does.

One principle decides every design question: **take as little human attention as possible, and give as much value as possible.**

- It acts only when an allowed person addresses it.
- It confirms a request once, then stays quiet until it has a result, one concrete question, or a failure to report.
- It reports honestly: an unfinished draft is "blocked", never "ready".

The design is inspired by DeepSeek's [dsh-superagent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) and its domain model. The code here is our own, built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk).

## Try it

Requires Node 24 or later and a logged-in Claude Code (or `ANTHROPIC_API_KEY`). There is no build step; Node runs the TypeScript directly.

```bash
npm install
```

```bash
bin/batman.js ask "create a file named hello.txt containing the word batman"
```

```bash
bin/batman.js once
```

`once` processes what is waiting and exits. `run` keeps listening. `status` shows what needs you; `log` shows what happened to every incoming message; `stop T1` stops a ticket.

Without a config file, batman listens only to `batman ask`, allows only your OS user, and keeps everything under `.batman/`.

### Before it starts

`run` and `once` check their setup first. If anything fails, they refuse to start, so nobody is told "On it" by an agent that cannot work. `batman check` runs the same checks on their own:

- **Claude**: one tiny real request. This also catches an expired login, which stored credentials would not show.
- **GitHub** (when configured): `gh` is logged in, and its account can see and push to the repository.
- **Checkout** (when configured): it is a clone of that repository, and its `origin/HEAD` names the default branch.

Each failure comes with its fix. `--no-check` skips the checks.

## Listening to GitHub

```bash
bin/batman.js init
```

Edit `batman.config.json`:

| Setting | Meaning |
| --- | --- |
| `sources.github.repo` | The one repository to watch, `owner/name` |
| `sources.github.mention` | The text that addresses the agent in an issue or comment, such as `@batman` |
| `sources.github.allow` | The GitHub logins that may ask for work, and whose review comments reach the work. Start with one |
| `sources.github.checkout` | A local clone of the repository. Each ticket gets a git worktree from it on its own branch, `batman/<ticket>` |
| `executor.prepare` | Optional shell command that replaces the worktree, run once per ticket. It receives `BATMAN_DIR`, `BATMAN_NAME`, `BATMAN_TICKET` and `BATMAN_BRANCH` |
| `executor.allowedTools` | The only tools a worker may use. Anything else is denied without asking |
| `executor.disallowedTools` | Denied even when allowed. By default: merging, force-pushing, and pushing to `main` or `master` |
| `executor.model`, `concurrency`, `pollSeconds`, `stateDir` | As named |

batman reads, comments and opens pull requests through the `gh` CLI, as whatever account `gh` is logged in to. Give it a dedicated account if you can: everything it posts is posted under that name.

### From request to merged pull request

1. Someone allowed comments `@batman fix the flaky login test` on an issue (or runs `batman ask`). batman answers once: "On it. Tracking this as T1."
2. The worker gets a worktree on `batman/t1-fix-the-flaky-login-test`, makes the change, pushes, and opens a pull request. batman links the pull request to T1 by its branch, not by the worker's word.
3. CI results on the pull request wake the worker. A failure gets fixed and pushed; a pass, with a self-reviewed diff, becomes "T1 is ready" with the link.
4. Review comments from allowed people reach the same worker, which answers them in new commits.
5. When a person merges or closes the pull request, T1 ends. `batman status` lists pull requests awaiting review under "Needs you".

## How it works

```
Source ──Trigger──▶ gate ──accept──▶ Ticket ──turn──▶ Executor
   ▲                  │                 │                 │
   │                ignore           follow-ups        report
   └──────────── reply, only when a person can act ◀──────┘
```

| Term | Meaning | Code |
| --- | --- | --- |
| Source | A stream of events and the way to write back to it. Drops the agent's own messages | `src/sources/` |
| Trigger | One immutable event: who sent it, on which thread, and whether it addressed the agent | `src/core/model.ts` |
| Gate | The deterministic check of who may start work. It never reads the message text, so nothing a message says can change who is allowed | `src/core/gate.ts` |
| Disposition | The record of what happened to a Trigger: accept, follow-up, resume, stop or ignore. Every Trigger gets one | `src/core/engine.ts` |
| Mandate | Why a Ticket's work may be done: who asked, where, for what, under which policy version | `src/core/model.ts` |
| Ticket | A unit of authorized work. It defines its own state from reports, not from the session | `src/core/engine.ts` |
| Executor | Runs one turn of work. One Claude session and one directory per Ticket, resumed across turns | `src/executor/` |
| Report | What a worker tells the host: progress, waiting, ready, blocked, failed or dropped. Only the ones a person can act on reach the thread | `prompts/worker.md` |

The rules that matter:

- **One Trigger, one Ticket.** Intake is idempotent, and each Source keeps its read position, so a restart replays nothing.
- **A ticket follows its pull requests.** Their CI results, merge and close reach it without granting anything new: they wake open work only, and never resume ended work.
- **Follow-ups need no mention.** An allowed person's later message on a thread with open work goes to that work. On finished work, it resumes the same session under the same Mandate, as long as the person who asked is still allowed.
- **Stop is final.** An allowed person saying "stop" to the agent ends the work on that thread. Stopped work receives nothing more; new work there needs a new request.
- **A turn must end with a report.** One that fails, or ends without reporting, is reported as a failure. The next message retries it.
- **Restarts are safe.** State is one JSON file written atomically. A turn interrupted by a restart runs again with a note saying so.

The core (`src/core/`) is pure and has no dependencies. Sources and the Executor are ports, so adding Slack or another executor does not touch it.

## What to know before pointing it at a real repository

- A worker runs commands as your OS user, with the tools in `executor.allowedTools` (Bash included by default). The allowed list is the boundary. Keep it short.
- Only allowed people's messages and reviews reach a worker. This is stricter than the reference design, which delivers every message on a subscribed thread as context.
- `disallowedTools` guards against mistakes; it is not a sandbox. A worker with Bash can still reach anything your user can.

## Not built yet

Proactive work from written rules (with an observe-only mode first), spending and time limits, a sandboxed shell, a chat Source, and a web panel.

## Development

```bash
npm run check
```

runs the typecheck and the tests.
