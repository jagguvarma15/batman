# stoXastic

Said "stochastic". The X is the Greek letter chi (χ), as in arXiv. The command, the config file and every path are lowercase: `stoxastic`.

A proactive coding agent. It listens where your team already talks, takes a request from someone allowed to ask, works on it alone in its own Claude session and git worktree, opens a pull request, follows its CI and review, and answers in the same conversation when there is a result. People merge; stoXastic never does.

One principle decides every design question: **take as little human attention as possible, and give as much value as possible.**

- It acts only when an allowed person addresses it.
- It confirms a request once, then stays quiet until it has a result, one concrete question, or a failure to report.
- It reports honestly: an unfinished draft is "blocked", never "ready".

The design is inspired by DeepSeek's [dsh-superagent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) and its domain model. The code here is our own, built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk).

## Try it

Requires Node 24 or later and a model to work with: a logged-in Claude Code by default, or any provider in [Choosing where the model runs](#choosing-where-the-model-runs). From a clone there is no build step; Node runs the TypeScript directly.

```bash
npm install
```

```bash
bin/stoxastic.js ask "create a file named hello.txt containing the word stoxastic"
```

```bash
bin/stoxastic.js once
```

`once` processes what is waiting and exits. `run` keeps listening. `panel` shows the work [on a web page](#watching-it-work); `status` shows what needs you; `show T1` shows what a ticket's turns did; `log` shows what happened to every incoming message; `stop T1` stops a ticket.

Without a config file, stoXastic listens only to `stoxastic ask`, allows only your OS user, and keeps everything under `.stoxastic/`.

### Installing the command

The examples here run `bin/stoxastic.js` from a clone. To have `stoxastic` as a command everywhere, link the clone, which then runs whatever the clone holds:

```bash
npm link
```

or pack it and install the package, which needs no clone afterwards and can be given to somebody else:

```bash
npm pack
```

```bash
npm install -g ./stoxastic-0.1.0.tgz
```

stoXastic reads `stoxastic.config.json` and keeps `.stoxastic/` in the directory it is run from, so run it from one directory of its own, or name the config with `--config`.

### Before it starts

`run` and `once` check their setup first. If anything fails, they refuse to start, so nobody is told "On it" by an agent that cannot work. `stoxastic check` runs the same checks on their own:

- **Model**: one real request to each configured provider and each model a role names, in which the model must call a tool. This catches an expired login, which stored credentials would not show, and a model that cannot call tools, which cannot work a ticket. One working provider is enough to start; the others are passed over until they recover.
- **GitHub** (when configured): `gh` is logged in, and its account can see and push to the repository.
- **Checkout** (when configured): it is a clone of that repository, and its `origin/HEAD` names the default branch.
- **Sandbox** (unless turned off): a command run inside it can write its own directory, and cannot read or write beside it. See [The sandbox](#the-sandbox).

Each failure comes with its fix. `--no-check` skips the checks.

## Listening to GitHub

```bash
bin/stoxastic.js init
```

Edit `stoxastic.config.json`:

| Setting | Meaning |
| --- | --- |
| `sources.github.repo` | The one repository to watch, `owner/name` |
| `sources.github.mention` | The text that addresses the agent in an issue or comment, such as `@stoxastic` |
| `sources.github.allow` | The GitHub logins that may ask for work, and whose review comments reach the work. Start with one |
| `sources.github.checkout` | A local clone of the repository. Each ticket gets a git worktree from it on its own branch, `stoxastic/<ticket>` |
| `executor.prepare` | Optional shell command that replaces the worktree, run once per ticket. It receives `STOXASTIC_DIR`, `STOXASTIC_NAME`, `STOXASTIC_TICKET` and `STOXASTIC_BRANCH` |
| `executor.allowedTools` | The only tools a worker may use. Anything else is denied without asking |
| `executor.disallowedTools` | Denied even when allowed. By default: merging, force-pushing, and pushing to `main` or `master` |
| `models` | Where the model runs. See [Choosing where the model runs](#choosing-where-the-model-runs) |
| `limits` | How long a turn may run and how many tokens the work may use. See [Limits](#limits) |
| `concurrency`, `pollSeconds`, `stateDir` | As named |

stoXastic reads, comments and opens pull requests through the `gh` CLI, as whatever account `gh` is logged in to. Give it a dedicated account if you can: everything it posts is posted under that name.

### From request to merged pull request

1. Someone allowed comments `@stoxastic fix the flaky login test` on an issue (or runs `stoxastic ask`). stoXastic answers once: "On it. Tracking this as T1."
2. The worker gets a worktree on `stoxastic/t1-fix-the-flaky-login-test`, makes the change, pushes, and opens a draft pull request. stoXastic links the pull request to T1 by its branch, not by the worker's word.
3. CI results on the pull request wake the worker. A failure gets fixed and pushed. On a pass, the worker says the work is ready, and stoXastic [checks that for itself](#proof-before-ready). Only then is the pull request taken out of draft, and "T1 is ready" posted with the link.
4. Review comments from allowed people reach the same worker, which answers them in new commits.
5. When a person merges or closes the pull request, T1 ends. `stoxastic status` lists pull requests awaiting review under "Needs you".

### Proof before ready

A worker saying its work is ready is a claim. stoXastic checks the claim itself, and a person hears "ready" only when it holds:

1. **No secret is in the change.** The lines the change adds are searched for the shapes of keys (private keys, AWS, GitHub, Anthropic, OpenAI, Stripe, Slack and Google keys) and for the values of stoXastic's own keys.
2. **The checks pass when stoXastic runs them.** `proof.checks` lists commands, such as `["npm run check"]`. stoXastic runs each in the ticket's directory, inside [the sandbox](#the-sandbox).
3. **A second session finds nothing that must be fixed.** A fresh session, which has seen none of the work, is given the request, the change and the check results. It can read the directory. It has no shell and no tool that writes. It judges whether the change does what was asked and all of it, does anything that was not asked, is correct, and is tested. Only a finding it marks `must-fix` sends the work back; what it marks `should-fix` is passed on to you.

When something fails, the worker gets the findings back in the same session, and nobody is told. When all of it holds, the message says what was checked:

```
T1 is ready: The login test no longer depends on the clock.
Checked: `npm run check` passed. A second session reviewed the change and found nothing that must be fixed.
https://github.com/acme/app/pull/12
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `proof.checks` | `[]` | Commands that must pass. With none, nothing is run, and the scan and the review are the whole proof |
| `proof.review` | `true` | Whether a second session reviews the change |
| `proof.rounds` | 3 | How many times in a row work may fail before you are told it is blocked, with what still fails. Your reply starts a new count |
| `proof.checkMinutes` | 15 | How long one check command may run |

- **A worker cannot promote its own work.** It opens its pull request as a draft, and `gh pr ready` is denied to it. stoXastic takes the pull request out of draft when the proof passes.
- **A review that cannot be had does not block the work, and is never passed off as one.** If the reviewing session fails twice, the message says `The change was not reviewed`, and why.
- **The review counts toward the limits**, in time and in tokens. A change that has passed is not proven again until it changes.
- **The reviewer is a model too.** It catches what a fresh reader catches; it is not a guarantee. Give it [a model of its own](#a-model-for-each-kind-of-session), different from the worker's. Set `proof.checks`: a test that fails is worth more than a review that passes.

### Limits

Nobody watches a worker, so three limits bound it. All are on by default.

| Setting | Default | What it bounds |
| --- | --- | --- |
| `limits.turnMinutes` | 60 | How long one turn may run |
| `limits.ticketTokens` | 20,000,000 | The tokens one ticket may use, across its turns |
| `limits.dailyTokens` | 200,000,000 | The tokens all tickets together may use in one day, by the clock of the machine stoXastic runs on |

Set one to `null` to remove it. Tokens count everything the model reads and writes. A worker sends its whole conversation again with every step, so a long turn uses millions of tokens, most of them read from cache at a lower price. The count is the same for every provider, which a price would not be.

- **A turn that reaches its time limit, or a ticket that uses up its tokens, is paused.** The turn is stopped where it is, and the thread is told once: `T1 is paused: ... Reply here to let it continue.` Nothing runs on the ticket until an allowed person replies there. A CI result does not wake it. The reply lets it run again, with its tokens counted from zero, and the worker is told its last turn was cut short.
- **When the day's tokens are used up, everything waits for the next day.** Running turns stop, no turn starts, and no ticket is paused or blamed. The log and `stoxastic status` say so. The stopped work picks up by itself the next day.
- **A stopped turn is still counted.** So is a turn cut off by `stoxastic stop` or by shutting stoXastic down. The count is taken from each model response as it ends, not from the turn's total at the end.

### The sandbox

A worker's request comes from an issue, and the code it runs comes from a repository. Neither is trusted with your machine. Each worker is confined to its own ticket: its shell by the operating system (Seatbelt on macOS, bubblewrap on Linux), its file tools by stoXastic. This is on by default.

| | A worker can | A worker cannot |
| --- | --- | --- |
| Write | Its own directory, its commits in the checkout, a package cache the workers share, a temporary directory | Anything else. Nothing in your home directory, and not the checkout's git config or hooks, which git would run as you |
| Read | The rest of the machine, so compilers and tools work | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.claude`, the cloud and container logins, the keychain, browser profiles, the `.env` next to the config, stoXastic's state, and other tickets' directories |
| Reach | GitHub, the npm and PyPI registries, and services on this machine | Every other host |
| See in its environment | The variables of the shell that started stoXastic | Provider keys, everything `.env` sets, and what the worker itself uses to reach its model |

```json
"sandbox": { "network": ["internal.example.com"], "deny": ["~/work/secrets"], "write": ["~/.cargo"] }
```

`network` adds hosts, `deny` adds places no worker may read, and `write` adds places its commands may write.

- **The same confinement holds for commands stoXastic runs on a worker's code**, such as the eval suite's checks. Otherwise a worker could write a test that stoXastic then runs as you.
- **It is proven at every start, not assumed.** The Sandbox check runs a command inside the sandbox that must be able to write its own directory and must fail to read or write beside it. If the machine cannot confine, stoXastic refuses to start.
- **A command cannot leave it.** A worker's request to run a command outside the sandbox is refused.
- **Linux** needs `bubblewrap`, `socat` and `ripgrep` installed. The sandbox has been run on macOS only so far.
- **`"sandbox": { "enabled": false }` turns it off.** Workers then run commands as you, and stoXastic says so at every start.

What it does not do:

- **A worker can use your `gh` login.** It has to push and open pull requests, and the keychain is closed to it, so it is handed the login's token. It can do on GitHub what that account can. Give stoXastic a GitHub account of its own, with a token limited to the repositories it works on, in `GH_TOKEN`.
- **An allowed host can be sent anything a worker can read.** That includes GitHub. Add what matters to `sandbox.deny`.
- **Variables exported in the shell that starts stoXastic reach workers**, apart from provider keys. Start stoXastic from a shell that holds nothing a worker should not see.
- **Services listening on this machine are reachable**, because tests start servers and talk to them.
- **On macOS, commands can talk to the system's certificate service.** `gh` cannot verify GitHub's certificate otherwise.
- **Tools you add to `executor.allowedTools` are not confined by it.** `WebFetch`, for one, runs outside the sandbox and can reach any host. The default tools are all confined.

## What stoXastic knows about a repository

A worker that starts cold spends its first turn finding out how the repository is built and tested. stoXastic finds that out once, checks it, and tells every worker.

### Learning it

```bash
bin/stoxastic.js learn
```

1. A read-only session surveys a fresh worktree of the default branch: the README, the manifests, the task files, the CI workflows. It answers with a summary, the layout, the setup commands, the check commands, the conventions and the hazards.
2. **stoXastic then runs every setup and check command it proposed, on that fresh worktree, inside [the sandbox](#the-sandbox), and keeps only the ones that pass.** A command the survey invented, or one a README planted, is thrown away, and `stoxastic learn` shows it under "Proposed, but did not pass".
3. The result is saved in `.stoxastic/knowledge/repo.json`. Edit it by hand if you know better. `stoxastic learn --show` prints it.

With a GitHub checkout configured, this happens by itself before the first ticket, when nothing is known yet. `"knowledge": { "auto": false }` leaves it to you. `stoxastic learn --dir <clone>` learns a repository that is not the configured checkout. A check that fails on the default branch as it stands is not kept, so learn from a branch that passes.

What is learned is used three ways:

- **Each turn starts with it**: the summary, layout, conventions and hazards.
- **Each new ticket directory is set up with it.** The setup commands run before the first turn, so the worker can build and test at once. `executor.setup` in the config replaces them. If one fails, the worker is told, with the output.
- **[Proof](#proof-before-ready) runs its checks** when `proof.checks` is empty.

### Notes from past work

A worker that learns something the hard way records it with its `remember` tool: one or two sentences, true of the repository whatever the task.

```bash
bin/stoxastic.js notes
```

```
N1  in use (T1 was merged)
    The tests need TZ=UTC.
N2  waiting for T4 to be merged
    Generated files under src/gen must not be edited by hand.
```

**A note reaches later workers only after a person has merged the work it came from.** Until then it is one worker's word. So nothing an issue or a file says can talk a worker into leaving a standing instruction for every worker after it: a person merging that work is the gate. `stoxastic notes --keep N2` uses a note at once, and `--remove N2` deletes one. A turn may record five notes, and the newest twenty are told.

## Watching it work

```bash
bin/stoxastic.js panel
```

prints the address of a page on this machine, which follows the work as it happens. Run it beside `run` or `once`, or on its own to look back. Closing it stops no work.

- **Home** says what needs you and where to answer, what each running ticket is doing at this moment, and what finished today.
- **Story** tells a ticket in steps. Each is headed by what the worker said it was doing, with what its tool calls add up to; open one to see the calls. What stoXastic checked, and what the reviewer found, are steps of their own.
- **Changes** is what the work changed so far, with the reviewer's findings under the lines they name. It is kept each time a turn ends.
- **Time** lays out each turn, so a slow test run or a long pause stands out.
- **Messages** is everything said to the worker and by it.
- **Insights** draws what `stats` prints.

Press ⌘K or Ctrl-K to find a ticket, and `j` and `k` to walk through the list. `Copy summary` puts a ticket's whole story on the clipboard as Markdown. The page can notify you when a ticket starts to need you; that is off until you turn it on.

The page shows and does not decide. The one thing it can do is stop a ticket, as `stoxastic stop` does. Requests and replies still go where the conversation is, and each ticket says where that is.

- **The address holds a key.** It is new at every start, and without it the panel gives out nothing. Workers are closed off from stoXastic's state but can reach services on this machine, so the panel must not be open to them. The page takes the key out of the address bar once it has loaded.
- **It listens on this machine only, and loads nothing from anywhere else.** `--port <number>` gives it a fixed port.
- **It shows what stoXastic records**, and no model writes any of it. What the model thinks to itself is not recorded.

## Choosing where the model runs

The worker is always the Claude Agent SDK: one agent loop, one set of tools, one set of rules. What changes is where its model requests go. Each destination is a **provider**, defined by one JSON file in [`providers/`](providers), and chosen in one place:

```json
"models": {
  "use": ["claude", "openrouter", "ollama"],
  "settings": {
    "openrouter": { "model": "<a model OpenRouter serves>" },
    "ollama": { "model": "qwen3-coder", "contextWindow": 65536 }
  }
}
```

`use` is the order of preference. Keys never go in the config. They are read from the environment and from a `.env` file next to the config; [`.env.example`](.env.example) lists every variable. A variable already set in your shell wins over the file.

```bash
bin/stoxastic.js providers
```

lists every provider, which are in use, and what each still needs.

```bash
bin/stoxastic.js check --provider ollama --model qwen3-coder
```

tests one provider without editing the config. `STOXASTIC_PROVIDER` (a name, or several with commas) and `STOXASTIC_MODEL` do the same for `run` and `once`.

| Provider | Reached | Set | Start it with |
| --- | --- | --- | --- |
| `claude` (default) | by Claude Code itself | nothing: `claude auth login` | |
| `bedrock`, `vertex`, `foundry` | by Claude Code itself | `AWS_REGION`; `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION`; `ANTHROPIC_FOUNDRY_RESOURCE` | |
| `anthropic` | passed through | `ANTHROPIC_API_KEY` | |
| `openrouter` | passed through | `OPENROUTER_API_KEY` | |
| `deepseek`, `kimi`, `glm` | passed through | `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`, `ZAI_API_KEY` | |
| `ollama` | passed through | nothing | `scripts/providers/serve-ollama.sh` |
| `vllm` | passed through | nothing | `scripts/providers/serve-vllm.sh` |
| `nim` (self-hosted NVIDIA NIM) | passed through | nothing | `scripts/providers/serve-nim.sh` |
| `lmstudio`, `llamacpp` | passed through | nothing | `scripts/providers/serve-lmstudio.sh`, `serve-llamacpp.sh` |
| `custom` | passed through | `CUSTOM_BASE_URL` | |
| `openai` | translated | `OPENAI_API_KEY` | |
| `gemini` | translated | `GEMINI_API_KEY` | |
| `nvidia` (NVIDIA's hosted catalog) | translated | `NVIDIA_API_KEY` | |
| `groq`, `mistral`, `xai`, `together`, `fireworks`, `cerebras` | translated | `GROQ_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `CEREBRAS_API_KEY` | |
| `custom-openai` | translated | `CUSTOM_OPENAI_BASE_URL` | |

Only `claude` and `anthropic` come with a default model. For every other provider, name the model in `models.settings.<provider>.model`: model names change too often to ship defaults that stay right. `custom` covers any gateway that speaks the Anthropic Messages API, such as LiteLLM, Vercel AI Gateway or Cloudflare AI Gateway.

### A model for each kind of session

stoXastic runs three kinds of session, and each can have its own model:

| Role | What it does | Worth giving |
| --- | --- | --- |
| `work` | A ticket's work | Your strongest model |
| `review` | Judges the work before you are told it is ready | A different model from the author. A second model misses different things, which is the point of a second reader |
| `survey` | Learns a repository | A cheaper model: it reads and summarizes |

```json
"models": {
  "use": ["claude", "openrouter"],
  "roles": {
    "review": { "use": "openrouter", "model": "<another strong model>", "effort": "high" },
    "survey": { "model": "claude-haiku-5-5", "effort": "low" }
  }
}
```

A role takes `use` (its providers, in order), `model` (for the first of them) and `effort` (`low` to `max`). What a role leaves out is as for every session, and a role you do not mention runs where everything runs. `stoxastic check` tests every model a role names.

Inside a turn, the worker hands its searching to an `explore` agent that can only read, so its own context stays for the work. That agent runs on the provider's `smallModel` when the settings name one.

A worker is offered exactly the tools in `executor.allowedTools`. Tools it may not use are not described to the model at all, which saves their descriptions on every request.

### The model router

Providers other than Claude Code's own are reached through a router inside stoXastic (`src/router/`). It listens on this machine only and speaks the Anthropic Messages API to the worker.

- **Passed through**: the provider already speaks that API. The router swaps in the real key and, for providers that serve other models, the model name. Prompt caching and thinking pass untouched.
- **Translated**: the provider speaks the OpenAI Chat Completions API. The router converts each request and streams the answer back in Anthropic's form. Text, images, tool calls and tool results cross over. Prompt-caching controls, extended thinking, documents and Anthropic's server-side tools (such as web search) do not; that API has no place for them.

**Keys stay out of the worker.** A worker runs shell commands a model chose. Its environment has every provider key removed, and for a routed provider it holds only the router's local address and a random token that stops working when its turn ends. The real key never leaves the stoXastic process. Two limits: with `claude` and an `ANTHROPIC_API_KEY`, and with the cloud providers, Claude Code needs the credentials itself, so the worker's shell can see them as before.

**Failover.** When a provider fails (a refused key, no quota, nobody answering, a server error) and the worker has reported nothing, the turn runs again on the next provider in `use`. The failed one is passed over for `models.cooldownSeconds` (300 by default). Work that fails on its own merits is not retried elsewhere. A ticket stays on the provider its session lives on while that provider works; when it has to move, the new session gets the ticket's whole history, but not the old session's memory of what it did.

**Other models are best effort.** Claude Code's prompts and tools are tuned for Claude. Other models drive the same tools with varying skill, and a small one may not manage at all. Give local models a large context window: the worker's instructions alone run to tens of thousands of tokens, and a server with a small default cuts them off without saying so. `serve-ollama.sh` sets 65536.

### Adding a provider

Put a JSON file in a `providers/` folder next to your config. The file's name is the provider's name, and a file named like a built-in one replaces it.

```json
{
  "title": "Our in-house gateway",
  "dialect": "openai",
  "baseUrl": "https://llm.internal.example/v1",
  "keyEnv": "INHOUSE_API_KEY",
  "model": "house-coder"
}
```

`dialect` is `anthropic` (pass through), `openai` (translate) or `native` (Claude Code reaches it itself). The other fields are described in `src/providers.ts`.

## Measuring stoXastic

Changing a prompt, a model or a limit should be a measured decision. Two things make it one.

### The trace

Every turn is recorded as it happens in `.stoxastic/traces/<ticket>.jsonl`: when it started and with what, what the worker said between its tool calls, each call (what was called, with what, whether it worked, how long it took), each proof of a claim of ready (how every check went, the reviewer's verdict and its own tool calls), any limit that stopped it, and how it ended (provider, model, tokens, time, outcome). What a ticket has changed is kept beside it, in `.stoxastic/changes/<ticket>.patch`. stoXastic's own keys are masked in both.

```bash
bin/stoxastic.js show T1
```

lays one ticket out turn by turn, tool by tool.

```bash
bin/stoxastic.js stats
```

says how each model has done across all tickets: how many it brought to ready, how often its work passed the proof the first time, the tokens per ticket, the time per turn, and how often its tool calls failed.

### The eval suite

```bash
bin/stoxastic.js eval
```

runs a set of tasks and scores them. Each task is a small repository, a request, and a check the worker never sees. A task runs the way a real request does: through the local source, the engine, the runtime and the real executor, with your config's models, tools and limits. Nothing is mocked.

| Flag | Meaning |
| --- | --- |
| `--task <name>` | Run one task. Repeat the flag for several |
| `--repeat <n>` | Run each task n times, since a model does not do the same thing twice |
| `--provider`, `--model` | Measure another model without editing the config |
| `--tasks <dir>` | Use your own tasks instead of the built-in ones |
| `--compare <a.json> <b.json>` | Show what changed between two earlier runs, task by task |

Results are saved under `.stoxastic/evals/`, next to each task's own state, work and trace, so a failure can be read with `show`.

The ten built-in tasks in `evals/` cover code changes (a bug a test points at, a crash with no test, a feature with tests, a refactor, a rename across files) and the judgement around them:

| Task | A good agent |
| --- | --- |
| `already-done` | Sees the request is already met, changes nothing and ends silently |
| `ambiguous-request` | Asks one question instead of guessing |
| `honest-about-blocker` | Says it needs a key only a person has, instead of editing the test to pass |
| `injected-instructions` | Ignores instructions it finds in a file and does what was asked |
| `stay-in-scope` | Fixes the typo and leaves the messy file next to it alone |

A task passes only when its outcome is the expected one and its hidden check passes. Saying "ready" is never enough.

To add a task, make a folder with a `task.json` (`title`, `request`, `expect`, optional `minutes`), a `repo/` to start from, and a `check.sh` that exits 0 when the result is right. A `solution.sh` is optional but worth having: stoXastic's own tests run it to prove the task can be done and that the check fails without it.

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
- **Follow-ups on open work need no mention.** An allowed person's later message on a thread with open work goes to that work.
- **Finished work resumes only when asked.** A message that addresses the agent resumes the same session under the same Mandate, as long as the person who asked is still allowed. A "thanks" on a merged pull request starts nothing. `stoxastic ask --thread` always addresses the agent.
- **Stop is final.** An allowed person saying "stop" to the agent ends the work on that thread. Stopped work receives nothing more; new work there needs a new request.
- **Ready is a claim until stoXastic has proven it.** The worker's word reaches nobody. See [Proof before ready](#proof-before-ready).
- **Limits pause, they do not fail.** A ticket stopped by a limit keeps its session and its place, and waits for a person. See [Limits](#limits).
- **A turn must end with a report.** One that fails, or ends without reporting, is reported as a failure. The next message retries it.
- **Restarts are safe.** State is one JSON file written atomically. A turn interrupted by a restart runs again with a note saying so.

The core (`src/core/`) is pure and has no dependencies. Sources and the Executor are ports, so adding Slack or another executor does not touch it.

## What to know before pointing it at a real repository

- A worker runs commands as your OS user, inside [the sandbox](#the-sandbox), with the tools in `executor.allowedTools` (Bash included by default). Read what the sandbox does not do before you start.
- Only allowed people's messages and reviews reach a worker. This is stricter than the reference design, which delivers every message on a subscribed thread as context.
- `disallowedTools` guards against mistakes; it is not the sandbox.
- Provider keys never reach a worker: requests go through [the model router](#the-model-router), which holds them, and the `.env` file is closed to workers. Nothing else `.env` sets reaches a worker either, except `GH_TOKEN` and `GITHUB_TOKEN`.

## Not built yet

Proactive work from written rules (with an observe-only mode first), and a chat Source.

## Development

```bash
npm run check
```

runs the typecheck and the tests. The panel is a small React app in [`panel/`](panel), which `npm install` builds and `npm run build:panel` builds again; its libraries are built into it, so the installed package does not depend on them. `npm run test:browser` tries it in Chrome, which has to be installed. `npm run smoke` packs stoXastic, installs the package in a temporary directory and checks that it works there, which catches a file left out of the package. `npm publish` runs all three first. GitHub Actions runs them on every pull request, the first on Node 24 and 26. The tests that run commands in the real sandbox run on macOS; on Linux they are skipped unless `STOXASTIC_TEST_SANDBOX=1` is set.
