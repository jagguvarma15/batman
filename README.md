# agent-batman

A proactive coding agent. It listens where your team already talks, takes a request from someone allowed to ask, works on it alone in its own Claude session and directory, and answers in the same conversation when there is a result.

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

## Listening to GitHub

```bash
bin/batman.js init
```

Edit `batman.config.json`:

| Setting | Meaning |
| --- | --- |
| `sources.github.repo` | The one repository to watch, `owner/name` |
| `sources.github.mention` | The text that addresses the agent in an issue or comment, such as `@batman` |
| `sources.github.allow` | The GitHub logins that may ask for work. Start with one |
| `executor.prepare` | Shell command run once per ticket to create its directory, usually a clone or `git worktree add`. It receives `BATMAN_DIR`, `BATMAN_NAME` and `BATMAN_TICKET` |
| `executor.allowedTools` | The only tools a worker may use. Anything else is denied without asking |
| `executor.model`, `concurrency`, `pollSeconds`, `stateDir` | As named |

batman reads and comments through the `gh` CLI, as whatever account `gh` is logged in to. Give it a dedicated account if you can: everything it posts is posted under that name.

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
- **Follow-ups need no mention.** An allowed person's later message on a thread with open work goes to that work. On finished work, it resumes the same session under the same Mandate, as long as the person who asked is still allowed.
- **Stop is final.** An allowed person saying "stop" to the agent ends the work on that thread. Stopped work receives nothing more; new work there needs a new request.
- **A turn must end with a report.** One that fails, or ends without reporting, is reported as a failure. The next message retries it.
- **Restarts are safe.** State is one JSON file written atomically. A turn interrupted by a restart runs again with a note saying so.

The core (`src/core/`) is pure and has no dependencies. Sources and the Executor are ports, so adding Slack or another executor does not touch it.

## What to know before pointing it at a real repository

- A worker runs commands as your OS user, with the tools in `executor.allowedTools` (Bash included by default). The allowed list is the boundary. Keep it short.
- Only allowed people's messages reach a worker. This is stricter than the reference design, which delivers every message on a subscribed thread as context.
- The GitHub write path (posting comments) is covered by tests against a fake `gh`, and the read path was checked against a live repository. A full round trip on a real repository has not been run yet.

## Not built yet

Proactive work from written rules (with an observe-only mode first), CI results and pull request reviews as Triggers, a ticket following its own pull request to merge, a chat Source, and a web panel.

## Development

```bash
npm run check
```

runs the typecheck and the tests.
