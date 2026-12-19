# pi-claude-session

Claude in [Pi](https://pi.dev) on the Claude subscription of this machine, with as few tokens as possible.

Each Pi session holds one `claude` process in JSON mode (`claude -p --input-format stream-json`). The process keeps the conversation, and each turn sends it only what is new. Pi's prompt replaces Claude Code's prompt, Claude Code's own tools are off, and Pi's tools reach the model under their own names, through an MCP server on the same input and output. The extension runs the unmodified `claude` binary with its own login and its own request label.

## Install

```sh
pi install git:github.com/uael/pi-claude-session
```

`claude` must be on the `PATH` and signed in.

## Use

```sh
pi --model claude-session/claude-opus-5-5
```

Pi runs a tool only once `claude` calls it. A call that `claude` refuses, such as one of an unknown tool or with a broken input, runs nothing, and Pi shows the refusal that the model got.

## Accounts

With several Claude subscriptions, each `claude` process runs as one of them, and an account that reaches a limit hands its sessions to the next. `claude-accounts.json` in Pi's folder, `~/.pi/agent`, names each account and its token of `claude setup-token`:

```json
{ "personal": "sk-ant-oat01-…", "work": "sk-ant-oat01-…" }
```

Keep that file out of any repository. Without it, `claude` runs on the login of the machine.

The setting `claude-session.prefer` of Pi gives the accounts to try first under a folder, in order. The longest folder that holds the working folder applies:

```json
"claude-session": { "prefer": { "~": ["personal"], "~/work": ["work"] } }
```

The other accounts follow, the least used first. A new process takes the first account that has not reached a limit, or the account of the last reply while its cache lives. When an account reaches a limit, or when its reply would be charged to usage credits, the reply moves to the next account, and every Pi of the machine leaves the account aside until the limit resets. `~/.pi/agent/claude-session/accounts` keeps what each account last told of its limits, and the footer shows the accounts in the order that the session takes them, with the percent that each one used of each window, the shortest first, or when it resets if it reached a limit, such as `work ━━━━━━━━ 3/40%  personal Mon 14:00`. A window that has reset since counts as empty. While the model is of this provider, the account in use is in bold, followed by a bar of its fullest window.

If all configured accounts reach a limit, the current request waits for the earliest reset. Pi shows when it will resume. A change to the account list or to a limit can release it sooner. Press Esc to cancel. Keep Pi open: this works for agent turns and summaries without starting a new turn.

## What saves tokens

- The cache lives for five minutes, whose writes cost 1.25 times an input token against 2 for an hour. A pause of more than five minutes writes the conversation again, unless the session compacts before it.
- After a restart, a branch, another effort or an abort, a new process resumes the session of `claude` at the last place that both share, and reads the rest from the cache.
- A copy of a session, such as a fork, resumes from the places of the session that it came from.
- When a section of Pi's prompt changes during a session, only the changed lines are sent.
- The summary of a compaction comes from a branch of the session, which reads the conversation from the cache.
- Pi sends no request that only keeps the cache warm.

## Limits

- Anthropic decides how `claude -p` counts against a plan, and may change it.
- Without configured accounts, a reply charged to usage credits stops Pi with an error.
- An account changes with its own cache: the first reply on it writes the conversation again.
- `~/.claude/projects` holds the sessions of `claude`, and `~/.pi/agent/claude-session` the places to resume them from. Without them, the next turn sends the conversation again.
- A change of Pi's declared tools during a session writes the cache again. With `"codemode": { "mode": "only" }`, Pi declares one tool, which stays the same.
- An extension that returns a whole `systemPrompt` from `before_agent_start` makes Pi send the current prompt at the head of each request, with no section updates in the conversation. A change of the prompt then reaches `claude` only in a new process, which writes the whole conversation to the cache again and drops every earlier thought. Such an extension should write its text in `event.systemPromptOptions.sections`.

## Probes

`npm run check` checks the types. The scripts run with `python3` from `probes/`:

| Script | What it shows | Quota |
| --- | --- | --- |
| `overhead.py`, `resume.py`, `interrupt.py`, `steer.py`, `hold.py <seconds>` | what `claude` sends, on a fake API | none |
| `limits.py [package]` | a quota reset, earlier availability and cancellation in Pi on a fake API | none |
| `context.py` | that a retry counts towards session usage but does not cause early compaction, on a fake API | none |
| `system.py [package] [extension...]` | that a new process keeps the system prompt after it changed, beside other extensions, in the real Pi on a fake API | none |
| `refused.py` | that Pi runs each call that `claude` runs, once, and no other, on a fake API | none |
| `shape.py`, `baseline.py` | what the extension sends on Opus, also next to plain Claude Code, on a fake API | none |
| `cache_lifetime.py`, `compaction.py` | the cost of a cache lifetime and of a compaction window on the transcripts of this machine | none |
| `real.py`, `pi_run.py [provider]`, `scenario.py <provider>` | tokens read, written and sent, with Haiku | a little |

## License

[Apache 2.0](LICENSE)
