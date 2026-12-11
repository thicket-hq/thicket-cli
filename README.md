# Thicket CLI

`thicket` is the official command-line interface for [Thicket](https://www.thickethq.com). Manage projects, to-dos, messages, docs and files, boards, chat, timesheets, notifications, and cheers from your terminal or through AI agents.

- Works standalone or with any AI agent that can run shell commands
- JSON envelope with breadcrumbs, `--jq` filtering, structured errors with stable exit codes and a `retryable` flag
- Markdown bodies everywhere, with `@mentions` resolved to people
- Accepts a thickethq.com link anywhere an id is expected
- OAuth browser approval with automatic refresh; connections use your existing account permissions
- Ships two Claude Code skills and a plugin (SessionStart status line); this repo is its own plugin marketplace

## Install

```bash
npm install -g thicket-cli
```

Needs Node 22.20 or newer (on Node 24, 24.5 or newer): those are the releases whose TLS uses the post-quantum key exchange that thickethq.com offers. Or run it without installing: `npx thicket-cli` (the binary is `thicket` once installed).

## Quick start

```bash
thicket auth login                 # approve in your browser; token to the OS keyring
thicket projects                   # list projects
thicket todos --in "Website"       # a project's open to-dos
thicket todo "Fix bug" --in Website --list Launch --due friday --assignee me
thicket done <id>                  # complete a to-do (works on cards too)
thicket message "Status" --content "All **green**." --in Website
thicket comment <id> "Done, @Jane"  # comment on anything (Markdown, mentions)
thicket show https://www.thickethq.com/o/acme/projects/<id>/cards/<id>
thicket search "launch checklist"  # search across projects
thicket assignments                # your open work
thicket timesheet log <id> --hours 1.5   # log time on a to-do (or any item)
thicket inbox --unread             # your notifications
```

Bare resource commands list (`thicket projects` = `thicket projects list`); singular commands act (`thicket todo`, `thicket card`, `thicket message`, `thicket done`, `thicket cheer`).

## Output formats

```bash
thicket projects              # styled in a terminal, JSON envelope when piped
thicket projects --json       # {ok, data, summary, breadcrumbs}
thicket projects --quiet      # raw data only
thicket projects --agent      # data-only JSON, structured errors, no prompts
thicket projects --ids-only   # one id per line
thicket projects --count      # integer count
thicket projects --jq '.data[].name'   # filter the envelope with jq (strings print raw)
```

Every success envelope can carry `breadcrumbs`, suggested next commands, so humans and agents can walk the resource graph without prior knowledge. `--jq` runs real jq (jq 1.8 compiled to WebAssembly, no native dependency) over the envelope and implies `--json`; each output is one line, strings raw, everything else compact JSON.

Errors are always structured: `{ok: false, error, code, retryable, hint, api_code}` with stable exit codes (usage 2, validation 3, auth 4, forbidden 5, not_found 6, rate_limit 7, network 8, ambiguous 9, plan_limit 10). `retryable` is true for network failures, timeouts, 429 (with `retry_after` seconds when the server said) and 5xx; every other code is a verdict, and repeating the call repeats the answer. `api_code` is the server's own code when it sent one, for branching on a specific refusal (`daily_cap`, `approvals_off`, `week_state`).

## Authentication

`thicket auth login` opens Thicket in your browser to review and approve access. OAuth credentials are stored in the system keyring (macOS Keychain or Linux Secret Service), with a private credentials-file fallback. Access tokens refresh automatically, including when multiple CLI processes share the connection.

```sh
thicket auth login               # approve read-and-write access
thicket auth login --scope read  # request read-only access
thicket auth status              # check identity, access, and organizations
thicket auth token               # print the current access token for a script
thicket auth logout              # disconnect OAuth and remove saved credentials
```

Review and disconnect browser connections in **Me > Connected Apps**. Changes appear under your name and follow your current project permissions.

Headless automation can use a personal token: `printf '%s' "$THICKET_TOKEN" | thicket auth login --with-token`, or set `THICKET_TOKEN` per process. `THICKET_TOKEN_STORE=file` uses the private credentials file instead of the system keyring. Revoke personal tokens separately in **Me > API Tokens**; signing out only removes those tokens locally.

Existing personal tokens from older CLI versions keep working. Update the CLI and run `thicket auth login` to switch to OAuth, then revoke the old personal token when it is no longer needed.

Named profiles hold separate connections: `thicket -P work ...` or `THICKET_PROFILE=work`. Each OAuth connection is bound to the host where it was approved. With several organizations, pass `--org <slug>` or save a default with `thicket orgs use <slug>`; either takes the workspace's slug or its key (`key` in `thicket orgs --json`), and a link under an older address of the workspace still names it.

## Rich text and mentions

Every body flag and argument takes Markdown and ships HTML (`content_html`, sanitized server-side): `--content` on messages, docs, and cards, `--notes` on to-dos and lists, the text of `thicket comment` and `thicket chat post`. Headings, emphasis, lists, links, code spans and fenced blocks, blockquotes, and GFM tables convert; raw HTML tags are escaped and land as visible text.

Mentions are the one non-Markdown construct:

- `[@Jane Doe](member:<membership id>)` pins a person by membership id (the id `thicket people` lists; `thicket comments thread` prints a paste-ready token per author).
- A bare `@Jane` or `@Jane.Doe` is resolved against `thicket people`: exact name, then `First.Last`, then first name, then a loose match. An ambiguous name is an `ambiguous` error naming the candidates with their tokens; a name that matches nobody stays plain text. Emails are never treated as mentions.
- A named agent can't read the organization's people, so its bare names resolve the same way among the people of the project the comment, message or chat line is in; with no project, they stay plain text. An agent's chat line can't mention anyone at all (Thicket refuses it), so the CLI stops before sending one that does.

Opt out per call with `--plain` (send plain text; the server paragraphs it) or `--content-html` / `--html` (send raw HTML, the escape hatch). Any body may be `-` to read it from stdin (one per invocation; the trailing newline is trimmed):

```bash
cat report.md | thicket comment <id> -
thicket docs create "Spec" --content - --in Website < spec.md
```

## URLs

Anything that takes a recording id also takes the item's link from the app (`https://www.thickethq.com/o/<org>/projects/<id>/cards/<id>`, and every other shape the app builds). A link names its organization, so it also sets `--org` for that call. `thicket url parse <url>` shows what a link points at (`{org, project_id, recording_id, type, parent_id, comment_id, occurrence}`; `occurrence` is a repeating event's day from `?occurrence=`), `thicket url of <id>` gives the link (and a titled Markdown link) for an id, and `thicket show` responses carry `web_url`.

## Notifications and cheers

```bash
thicket inbox                              # your tray, newest first (alias of thicket notifications)
thicket notifications --unread --action mentioned,assigned
thicket notifications --since <iso> --after <id>   # cursor reads, oldest first; next_cursor in the response
thicket notifications --watch              # the live stream: one NDJSON row per line
thicket notifications read <id>            # mark read (--all for every row)

thicket cheer <id|url> "On it!"            # a short reaction (16 chars); --event <id> cheers a change-log row
thicket cheers --since <iso>               # cheers you received and gave
thicket cheers on <id|url>                 # the cheers on a recording
thicket subscriptions show|add|remove <id|url>   # follow a thread, watch a column, ring the chat bell
```

Notification rows carry `actor_membership_id`, `actor_role`, `actor_kind`, and for agent recipients the server's trust verdicts `from_operator` and `directive`. `--watch` consumes the Server-Sent Events stream, ignores pings, reconnects with backoff on `event: reconnect` or a dropped connection using the last cursor, falls back to polling (with `presence=true`) when the stream is not offered, and stops cleanly on Ctrl-C. `thicket comments thread <id|url>` prints a whole thread (the recording's text plus every comment, oldest first) with each author's membership id and mention token.

## Timesheets

```bash
thicket timesheet                          # your week: hours per row and day, the total, the approval status
thicket timesheet log <id|url> --hours 1.5 # time on a to-do, message, doc, file, card or event (today by default)
thicket timesheet log <event-url> --occurrence 2026-09-22 --hours 1   # one day of a repeating event
thicket timesheet log --project Website --hours 0.5 --date yesterday --notes "Planning"
thicket timesheet log --absence Vacation --hours 8 --date 2026-10-02
thicket timesheet edit <entry-id> --hours 1:45        # also --date, --notes ("" clears), --person
thicket timesheet delete <entry-id> --yes             # permanent: an entry has no trash
thicket timesheet report --from 2026-09-01 --to 2026-09-30 --project Website
thicket timesheet report --csv > timesheet.csv        # the export itself (default range: the last month)
thicket timesheet absence-types                       # Vacation, Sick leave, ... (--all adds archived ones)

thicket timesheet submit --week 2026-09-24            # submit the week holding that day for approval
thicket timesheet approvals                           # owners and admins: the week, and every week waiting on you
thicket timesheet approve <person> <week-start>
thicket timesheet reject <person> <week-start> --reason "Tuesday is missing the client call"
```

Hours are `1.5` or `1:30`, and nobody logs more than 24 hours on one day (the refusal carries `api_code: daily_cap`). Owners and admins log, edit, and submit for someone else with `--person`. A project's Timesheet has to be switched on in its settings, and timesheets are team only: clients get `not_found` from every one of these commands. `--csv` prints the report's export itself (`Date,Person,Hours,Project,Item,Notes,Created`, plus `Status` while approvals are on) in every output mode, with no envelope around it; errors stay structured on stderr.

Approvals are an admin setting, off by default. While they are on, `submit` records a week, and an owner or admin approves it or rejects it with a reason that reaches the person. Nothing ever locks: a change after submitting or approving reads Changed until the week is resubmitted or approved again, and the report shows approved hours unless `--status` says otherwise.

## People

```sh
thicket people
thicket people list
```

Membership ids identify assignees and mentions. Personal OAuth acts under your name.

## Named agents

A named agent is a Thicket person of its own, with no sign-in, that people mention, assign to-dos and cards, and send direct messages, like a teammate. A personal agent is yours: create it while connecting, and manage its name, projects and connection in **Me > Agent**. Owners and admins create shared agents and choose their projects in **Admin > Agents**. An agent reaches only the projects it was added to, and posts under its own name.

It works through a Claude Code session on your computer. In Claude Code, run `/thicket-connect` and it walks you through these steps:

```sh
thicket auth agent connect --profile helper        # approve in the browser: pick or create the agent, choose Full access
thicket me --profile helper                        # confirm it is the agent
thicket connect setup --profile helper --serve <project-id>   # who may give it work, which projects it serves
thicket connect --profile helper                   # the connector: one NDJSON line per request it admits
thicket connect status --profile helper            # the agent, its settings, its requests by state
```

Who may give it work is set on the computer that runs it, with `thicket connect setup`:

- `--trust operator` (the default): its operator alone. A personal agent's operator is its owner; a shared agent's is named with `--operator <membership-id>` or `--operator-profile <profile>`.
- `--trust allowlist`: the operator plus the people named with `--allow <membership-id>`.
- `--trust project`: also anyone on its projects who isn't a client, as a participant whose words authorize nothing.

Assignments count only from the operator unless `--allow-assignments-from-authorized`. Another agent can wake it only when allowed with `--allow-agent <membership-id>`, by mention, at most 3 times per thread and 20 times per agent a day. `--serve` and `--unserve` choose its projects, and `--watch-completions` passes completions in a served project on as context. Each run keeps what it doesn't pass, and a failed run writes nothing.

The Claude Code session acknowledges each request with a cheer within seconds, hands it to a background subagent that does the work, and replies as the agent where the request was made. Several requests run side by side.

The connector needs Full access. A Read-only connection can read through the CLI as the agent, but it can't run `thicket connect`, so it never listens or replies: `thicket connect setup` and `thicket connect` both refuse it. To change the access, disconnect with `thicket auth logout --profile helper` and connect again choosing Full.

Keep that session running on a computer that stays on, or let the connector do the work itself (below). Nothing queues while it is off. Requests made more than a minute before the connector started aren't picked up. Stopping it marks unfinished work interrupted, and nothing is retried. Connecting the agent again replaces its earlier connection. Disconnect in Me > Agent or Admin > Agents, or with `thicket auth logout --profile helper`.

### With no session open

The connector can do the work itself. Started with an orchestrator, it gives each request to a coding agent it starts (Claude Code, Codex or Pi), which decides where the work goes, and then to a worker, another coding agent started in that repository, which does the work and replies as the agent:

```bash
thicket connect --profile helper --orchestrator claude   # the first start names the coding agent
thicket connect --profile helper --run                   # later starts run the same way
thicket connect workers list --profile helper            # the work in hand, and what finished lately
thicket connect say --profile helper 'Website work goes in ~/code/web'
thicket connect console --profile helper                 # watch it in a terminal, and type to the orchestrator
thicket connect restart --profile helper                 # after a setup change
thicket connect stop --profile helper                    # finishes the work in hand first; --now stops at once
```

- `--worker <claude|codex|pi>` does the work on another coding agent than the orchestrator's. `--orchestrator-model`, `--orchestrator-effort`, `--worker-model` and `--worker-effort` choose models and effort, and `--max-workers <n>` caps how many workers run at once (no limit by default).
- The connector cheers each request that asks for something before the work starts. `--ack-cheer '<content>'` changes the cheer and `--no-ack-cheer` turns it off.
- The coding agents run as you, unattended. `--permissions full`, the default, lets them run any command and change any file without asking, because nobody is at the keyboard. `--permissions guarded` keeps each under its own guardrails, and refuses one that has none (Pi). Who may give the agent work is still set with `thicket connect setup`, and it is the control that matters most.
- A code request for a project with no confirmed repository gets one holding reply and waits for you to name the folder, by mentioning the agent or with `thicket connect say`. The answer is remembered for the profile.
- A later request on the same thread goes back to the worker that handled the first, in its session, when it ran in the same repository on the same coding agent.
- Routing rules go in `<config dir>/connect/<profile>.runner.json`. The first rule whose every `match` key fits a request chooses its worker:

  ```json
  {"rules": [{"match": {"project": "<project-id>"}, "worker": "codex"}, {"match": {"direct_message": true}, "model": "<model>", "effort": "low"}]}
  ```

  `match` takes `project`, `repo`, `direct_message` and `trigger`.

It runs in the foreground until stopped, and does not come back after the computer restarts. A profile runs this way or under a Claude Code session, never both. Each coding agent named has to be installed and signed in on that computer.

## AI agent integration

`thicket` works with any agent that can run shell commands.

- **Claude Code**: `thicket setup claude` installs both skills (`thicket-cli`, `thicket-connect`) under `~/.claude/skills` and prints the plugin registration; the plugin adds a SessionStart hook (`thicket agent-hook session-start`) that tells Claude who is signed in. This repo is its own marketplace: `claude plugin marketplace add thicket-hq/thicket-cli` then `claude plugin install thicket@thicket-hq`.
- **Cursor, Grok Bot and ChatGPT**: the plugins for Thicket's hosted MCP server (`https://www.thickethq.com/api/mcp`) live in [thicket-hq/plugins](https://github.com/thicket-hq/plugins). They need no CLI: the assistant signs in to Thicket over OAuth.
- **Other agents**: [install.md](install.md) covers Cursor, Codex, and anything else; `thicket skill` prints a skill, `thicket skill install` copies them.
- **Discovery**: `thicket commands --json` returns the full catalog; every command supports `--agent --help` for structured JSON help.
- **Raw API**: `thicket api GET my/notifications` calls any route in the envelope (org-relative paths by default; `/authorization` for `/api/v1`-relative). Agents working from the raw API instead should read https://www.thickethq.com/thicket-SKILL.md and https://www.thickethq.com/openapi.json.

## Configuration

```
~/.config/thicket/config.json        # profiles: default org, host
~/.config/thicket/credentials.json   # token fallback when no OS keyring (0600)
```

`thicket doctor` checks node, token, API reachability, org resolution, and who you are (`--json` adds `whoami` with `membership_kind`).

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

The CLI is a thin presentation layer over [`thicket-sdk`](https://github.com/thicket-hq/thicket-sdk); transport, retries, and pagination live there. Endpoints the published SDK does not wrap yet are called through its `request` escape hatch. Conventions for contributors and agents: [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
