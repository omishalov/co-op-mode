# Co-op Mode in the cloud: a host for every room, with nothing installed

A design, and what of it is built on the branches `cloud-host` and, for repositories through the Co-op Mode GitHub App,
`github-app`. 6 December 2026. Everything below is built and tested against fakes, except what "What is not built yet"
lists. Nothing here has run against Boat, GitHub or a real key.

## In short

A **cloud-hosted room** is a room whose host is a Linux virtual machine (VM) of its own, run by a third program,
the **cloud service** (`co-op-mode cloud`). The VM runs the room's turns with Claude Code, exactly as
`co-op-mode host` does on a person's computer today. The operator of the relay pays for the turns with their own
API key, which never leaves the cloud service. The VM sleeps when the room is quiet and costs nothing then.

```
 people (app, or a browser seat)                relay (Render)                     cloud service (Render)
        |  messages, as today  ------------------->|<----- control channel ------------|  holds: model key, Boat key,
        |                                          |  (WebSocket, shared secret)       |  room tokens, spending, VMs
        |                                          |                                    |
        |                                          |<---- host seat (app in the VM) --+ |  Boat API: create, resume,
        |                                          |                                  | |  stop, delete, run command
                                                                                      | |
                                              one VM per room (Boat) ------------------+ |
                                              co-op-mode host --machine                  |
                                              Claude Code, ANTHROPIC_BASE_URL ---> model proxy (/model) ---> Anthropic API
                                              ANTHROPIC_API_KEY = a room token          adds the real key, counts, refuses
```

Three rules hold throughout:

1. **The relay never sees a model key.** It holds a shared secret that lets the cloud service connect to it, and
   learns which rooms are hosted in the cloud and when they need waking. Nothing else.
2. **No key ever enters a VM.** Claude Code in the VM talks to the model through the cloud service's proxy, with
   a token that only opens that proxy, only for that room, and only up to that room's limit. The proxy swaps in
   the real key.
3. **A quiet room costs nothing.** A VM is started when a message waits for it and stopped after a quiet period.

## What was read

### Boat (docs.boat.dev, read 6 December 2026)

- Sandboxes are "full Ubuntu virtual machines" billed per second; Ubuntu 24.04, Node.js 24 by default, git 2.43,
  Docker, and Claude Code and Codex installed system-wide; the user is `user` with passwordless `sudo`.
  ([docs.boat.dev](https://docs.boat.dev/), [machines/tools](https://docs.boat.dev/machines/tools.md))
- HTTP API at `https://boat.dev/api/v1`, `Authorization: Bearer <key>`. Sandboxes: `POST /sandboxes` (body
  `type`, `name`, `labels`, `ttlSeconds`, `noEnv`, `network`, `env`, `setupScript`, and more; `Idempotency-Key`
  header), `GET /sandboxes?label=key=value`, `GET /sandboxes/{id}` (`sandbox.state`), `PATCH /sandboxes/{id}`
  (`ttlSeconds`, `extendOnly`, `labels`), `POST /sandboxes/{id}/stop`, `POST /sandboxes/{id}/resume`,
  `DELETE /sandboxes/{id}` with `X-Ascii-Confirm-Delete: <id>`. Commands: `POST /sandboxes/{id}/commands` with
  `command`, `env`, `stdin`, `timeoutSeconds` (30 s default, 600 at most), answered with `exitCode`, `stdout`,
  `stderr`, `timedOut`; "`env` and `stdin` are not saved in command history". States: `provisioning`,
  `provisioned`, `cloning`, `ready`, `idle`, `running`, `archiving`, `archived` (stopped), `error`.
  ([api/v1](https://docs.boat.dev/api/v1.md), [OpenAPI file](https://docs.boat.dev/openapi/boat-v1.yaml))
- Prices per hour while running: `small` (2 vCPU, 4 GB) $0.018, `default` (4 vCPU, 8 GB) $0.036, `large` $0.072,
  `xlarge` $0.200. "A stopped sandbox costs no machine time." Plans start at $20 a month, which "returns as
  included VM time" (555 hours of `default`). Egress is not billed. Starts beyond the plan's included number cost
  $0.03 to $0.07 each. ([pricing](https://docs.boat.dev/pricing.md))
- A stopped sandbox's disk "is kept for at least 14 days" free; after that automated cleanup may delete it (it was
  in report-only mode when read), and then the sandbox cannot be resumed (`snapshot_data_expired`). Automatic
  snapshots are free; *saved* snapshots beyond the plan's 10 cost $0.056 a day each.
  ([pricing](https://docs.boat.dev/pricing.md), [limits](https://docs.boat.dev/limits.md), [faq](https://docs.boat.dev/faq.md))
- Resume takes "a few seconds". After a stop, "programs that you started by hand do not come back", but an
  enabled systemd service "starts again by itself"; Boat's own recipe writes the unit with
  `sudo tee /etc/systemd/system/<name>.service` and runs `sudo systemctl enable --now <name>`.
  ([faq](https://docs.boat.dev/faq.md), [always-on services](https://docs.boat.dev/long-running-tasks/always-on-services.md))
- A sandbox "stops by itself 1 hour after it starts or resumes" unless told otherwise; `ttlSeconds` up to 30 days,
  or `null` for none. ([long-running tasks](https://docs.boat.dev/long-running-tasks.md), [limits](https://docs.boat.dev/limits.md))
- Keys connected to the Boat account "reach every sandbox"; `--no-env` (`noEnv: true`) gives a sandbox none of
  the account's secrets. Boat also "writes an API key into each sandbox for the boat CLI there" unless `--no-env`.
  ([integrated-agents/keys](https://docs.boat.dev/integrated-agents/keys.md), [api-keys/scopes](https://docs.boat.dev/api-keys/scopes.md))
- Limits on the $20 plan: 100 sandboxes at once, 12 starts a minute, 60 an hour, 200 a day; a stopped sandbox
  does not count towards "at once". ([limits](https://docs.boat.dev/limits.md))
- Boat's platform guide lists "stop and resume around usage" as a pattern at "$1 to $5 per month for a typical
  user". ([platform-guide](https://docs.boat.dev/platform-guide))

Not found in Boat's pages, and so not relied on: that a request to a sandbox's address wakes it; whether
`PATCH ttlSeconds` with `extendOnly` restarts the auto-stop clock from now; the exact field that holds the list in
`GET /sandboxes` (the code accepts `sandboxes`, `items` or `data`); whether `command` is run through a shell (the
code assumes it is, as `boat exec` suggests).

### Claude Code (code.claude.com, read 6 December 2026)

- `ANTHROPIC_BASE_URL` points Claude Code at a gateway. The credential goes in `ANTHROPIC_AUTH_TOKEN` (sent as
  `Authorization: Bearer`) or `ANTHROPIC_API_KEY` (sent as `x-api-key`). "With `ANTHROPIC_API_KEY`, you are
  prompted once in interactive mode" only; headless `-p` uses it as it is.
  ([connect to a gateway](https://code.claude.com/docs/en/llm-gateway-connect.md))
- A gateway in the Anthropic format serves `/v1/messages` (inference posts to `/v1/messages?beta=true`) and,
  optionally, `/v1/messages/count_tokens`. It must forward `anthropic-version` and `anthropic-beta` unchanged,
  stream without buffering, and forward error bodies unmodified. It also sees a `HEAD /api/hello` warm-up it may
  refuse, and, only with model discovery switched on, `GET /v1/models`.
  ([gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol.md))
- What does *not* go through the gateway: the fast-mode availability check and the WebFetch domain safety check
  call `api.anthropic.com` directly. The safety check sends "only the hostname". The fast-mode check is not sent
  when the key "isn't in the format of an Anthropic API key", which the room tokens are not. Version checks,
  telemetry, release notes and similar "nonessential" traffic go elsewhere and stop with
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which also turns auto-updates off.
  ([connect](https://code.claude.com/docs/en/llm-gateway-connect.md), [data usage](https://code.claude.com/docs/en/data-usage.md))
- So nothing in Claude Code's normal operation needs the real key: inference and token counting go to the proxy,
  and the two direct calls carry a hostname or are skipped.
- Seen, not only read (Claude Code 2.1.337, the one installed where this was built): with `ANTHROPIC_API_KEY` set to a
  room token, `claude auth status --json` says `"authMethod": "api_key"` and `"apiKeySource": "ANTHROPIC_API_KEY"`, so
  the host's check that it is signed in with a key, not a plan, passes in the VM. And by accident, during the end-to-end
  test, the real Claude Code was found on the fake machine's PATH ahead of the stand-in: it ran a whole turn through the
  proxy, with the room token, against the fake model API, and the room got the fake model's answer. It never reached a
  real API: its base URL was the proxy, and the proxy's upstream was the fake.

### The Anthropic API (platform.claude.com, read 6 December 2026)

- Prices per million tokens (input / output / 5-minute cache write / 1-hour cache write / cache read): Opus 5.5
  $4 / $20 / $5 / $8 / $0.20; Sonnet 5.5 $2 / $10 / $2.50 / $4 / $0.10; Haiku 5.5 $0.10 / $0.50 / $0.125 / $0.20 /
  $0.01 for prompts up to 100,000 tokens and $0.50 / $2.50 / $0.625 / $1 / $0.05 above; Fable 5.2 $8 / $40 / $10 /
  $16 / $0.20. Web search $10 per 1,000 searches; web fetch has no charge beyond tokens.
  ([pricing](https://platform.claude.com/docs/en/about-claude/pricing))
- In a stream, `message_start` carries the message's `usage`, and "the token counts shown in the `usage` field of
  the `message_delta` event are *cumulative*". ([streaming](https://platform.claude.com/docs/en/build-with-claude/streaming))
- `cache_creation_input_tokens` "equals the sum of the values in the `cache_creation` object", which splits writes
  into `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`. ([prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching))

### Codex, for later (developers.openai.com, read 6 December 2026)

Codex reads providers only from the user's own `~/.codex/config.toml` (a project's `.codex/config.toml` may not set
them), as `[model_providers.<id>]` with `base_url`, `env_key` (the *name* of the variable holding the key) and
`wire_api = "responses"`, or `openai_base_url` for the built-in provider. Boat notes that "Codex ignores
OPENAI_BASE_URL itself". ([advanced configuration](https://developers.openai.com/codex/config-advanced),
[Boat keys](https://docs.boat.dev/integrated-agents/keys.md))

## The pieces

### The relay (protocol 17)

The relay learns three things and does three things. It never calls the cloud service; the cloud service dials in.

- **A shared secret**, `CO_OP_MODE_CLOUD_SECRET`. A WebSocket on `/ws` whose first message is `cloud.hello` with
  that secret becomes the relay's **cloud link**. One at a time; a new one replaces the old. Wrong secrets count
  as wrong guesses, like wrong passwords.
- **Which rooms are cloud-hosted.** A room made with `cloud: true` in its `hello` gets a seat for the cloud host
  at once, named "Cloud", made the room's host (`HostState.cloud: true`), and away until its VM connects. The relay
  makes a random key for that seat and hands it to the cloud service over the link; once the cloud service says
  `cloud.ack`, the relay forgets the key and keeps only its hash, as for every seat.
- **When a room needs its VM.** For each cloud room the link carries its live state: how many messages wait, which
  turn runs, whether the host is connected, whether the room was put to sleep. The cloud service decides.

It does: grant a turn to the cloud host only while the room is awake (`cloud.sleep` / `cloud.wake`); end a running
turn when the cloud service says its VM died (`cloud.fail`); and tell the cloud service when a cloud room is gone.

Making a cloud room needs the relay's room-making password (a relay with no password offers no cloud rooms) and a
cloud link. `/app/version` says `cloud: true` while both hold, so an app can offer the choice.

### The cloud service

One Node process, one port. It holds the model key, the Boat key, the room tokens' hashes, each room's spending,
and its own record of VMs, in a folder on a persistent disk. It has:

- **the relay link**, which reconnects by itself;
- **the model proxy**, under `/model`;
- **the VM provider**, an interface with a Boat implementation (HTTP) and, for tests, a fake Boat that speaks the
  same HTTP API with local processes for VMs;
- **the status page**, `/status`, behind a password;
- **the room loop**, which every few seconds compares each room's state with its VM's and acts.

### The VM

Made with `noEnv: true`, so Boat puts none of the account's secrets and no Boat key in it. Boat's own user, `user`,
keeps its passwordless sudo: the cloud service administers the VM through Boat's command API as that user, and nothing
in the room runs as it.

The room runs on the VM as two users of its own, so that what the room runs cannot reach the room's seat:

- **`coop-host`** runs the app, as the room's host. It alone can read the room's seat, its own environment file and the
  app's data folder. Its one use of sudo is to start a program as `coop-room`, through one launcher.
- **`coop-room`** runs Claude Code and every command Claude Code runs: the commands other people in the room asked for,
  and those a web page Claude read steered. It has no sudo, no password, no group but its own, and everything it runs
  runs with Linux's `no_new_privs`, so neither sudo nor any set-user-ID program gives it more. Its home folder,
  `/workspace` and `/uploads` are its own.

The cloud service sets the VM up with eight commands through Boat's command API (`setupSteps` in
`src/cloud/vmSetup.ts`), each safe to run again on a VM that already has what it makes. Secrets travel only on a
command's standard input, never in the command, which Boat keeps in its history.

1. **Preparing.** Checks for node, git, curl, sudo, useradd, usermod, visudo, setpriv, passwd and getent; installs
   Claude Code if it is missing. Adds `coop-host` (a system user, no login shell) and `coop-room` if they are not
   there, takes each out of every group but its own (`usermod --groups ''`), and closes each home folder to everyone
   else (`chmod 700`). Locks any of `root`, `user`, `coop-host` and `coop-room` whose password is empty, since `su`
   would let anyone on the machine into it. Puts `coop-room` in `/etc/cron.deny` and `/etc/at.deny`, so that nothing it
   schedules runs later outside the host. Makes the host's folders (`/home/coop-host/.co-op-mode`, its data, and
   `/home/coop-host/.co-op-mode-cloud`, mode 700), `/workspace` and `/uploads` (`coop-room`'s, mode 700),
   `/usr/local/libexec/co-op-mode` (root's), and `/opt/co-op-mode`, where it puts the app from the relay
   (`/app/co-op-mode.cjs`): `coop-host`'s, mode 755, the file 644. Anyone may read the app, since the room's tool server is
   the app too, and only the host may change it, as it does when it updates itself.
2. **The launcher**, `/usr/local/libexec/co-op-mode/room`, root's, mode 755. `room [--model] [--cwd <folder>]
   [NAME=value ...] -- <program> ...` checks that it runs as `coop-room`, starts the program in the folder given with an
   environment built from nothing (`env -i`: `coop-room`'s `HOME`, `USER`, `LOGNAME` and `SHELL`, `LANG`, a plain `PATH`,
   the variables given, and, with `--model`, the room's way to the model from `room.env` beside it), and through
   `setpriv --no-new-privs`. It refuses variables named `ANTHROPIC_*` or `LD_*` from its caller. `room --git-credential
   get` is git's credential helper for the git proxy: it starts nothing, and prints the room's token from `room.env` for
   the cloud service's own host only (see "Rooms hosted in the cloud", under the GitHub App).
3. **The rule for sudo**, `/etc/sudoers.d/co-op-mode`, mode 440, checked with `visudo -cf` before it is moved into place
   (a rule sudo cannot read would leave sudo refusing everything on the VM, Boat's commands too):

   ```
   Defaults!/usr/local/libexec/co-op-mode/room env_reset, !setenv
   coop-host ALL=(coop-room) NOPASSWD: /usr/local/libexec/co-op-mode/room
   ```

4. **The room's way to the model**, `/usr/local/libexec/co-op-mode/room.env`, owner root, group `coop-room`, mode 640:
   `ANTHROPIC_BASE_URL=<cloud service>/model`, `ANTHROPIC_API_KEY=<room token>`,
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1`.
5. **The host's environment**, `/home/coop-host/.co-op-mode-cloud/host.env`, `coop-host`'s, mode 600:
   `CO_OP_MODE_ROOM_USER=coop-room`, and, when the service has the GitHub App, `CO_OP_MODE_GIT_PROXY=<cloud service>/git`.
   It holds no token: the host has no credential at all, for the model or for git.
6. **The host's seat**, `/home/coop-host/.co-op-mode/config.json`, `coop-host`'s, mode 600.
7. **A check, on the VM itself, that the room is kept apart**, before the host starts. Each user must be in its own group
   only; `sudo -l -U coop-room` must say it may run nothing, and `sudo -l -U coop-host` list exactly the one rule
   above (an image whose sudo rules reach everyone fails here); and, through the host's own way in
   (`sudo -u coop-host sudo -u coop-room <launcher> ...`), the room's programs must run as `coop-room`, must fail to read
   the seat and the host's environment, to list the app's data folder and to use sudo, and Claude Code must get the
   room's token; and git's credential helper, the launcher's `--git-credential`, must answer with the token for the cloud
   service's own host and with nothing for github.com. Anything else stops the setup with what it found, and the host is
   not started.
8. **The service**, `co-op-mode-host`, written as Boat's guide does, with `User=coop-host`, `UMask=0077`, that
   environment file, and `node /opt/co-op-mode/co-op-mode.cjs host --machine --data /home/coop-host/.co-op-mode
   --relay <relay> --room <room id> --name Cloud --limit <dollars>`, `Restart=always`. Enabled, so it starts again
   whenever the VM is resumed. Stopping or restarting it ends everything the room started through it, since sudo keeps
   those in the service's control group.

`--machine` is the one new mode in the app: a repository room runs directly on the machine, in `/workspace`, instead
of in a Docker container. The VM is the sandbox. A room hosted in the cloud has a repository only through the Co-op Mode
GitHub App, which its machine fetches and pushes through the cloud service's git proxy ("Repositories through the Co-op
Mode GitHub App", below); on a relay whose cloud service has no app, it only talks. With `CO_OP_MODE_ROOM_USER` set, the
app runs as the host and does everything the room's files see as the room's user, through the launcher
(`src/client/workspace/roomUser.ts`):

- **Claude Code**, every time it is started (for a turn, and to ask its version and how it is signed in), with
  `--model`, its folder `~coop-room/.co-op-mode/claude`, and only the variables the turn sets for it. Its tool server is
  the app, started by Claude Code, so it runs as `coop-room` too, and so does every command it runs.
- **Git in `/workspace`**, the room's commands, the preview and a person's own Terminal commands. Git in a folder the
  room can change runs that folder's hooks and settings, so it never runs there as the host. The host's own copy of
  the repository, where it fetches and pushes, stays in its data folder, as on anyone's computer.
- **Every file the host reads or writes in the room's folders**: the session file it restores before a turn and reads
  after, the tool server's settings, the bundles that carry commits in and out of `/workspace`, attached files, and the
  files Claude shares, which are copied out into the host's own folder. Read as `coop-room`, a link the room put in
  place of one of them, to the host's seat say, reaches only what `coop-room` could read already. The session's id
  and the shared files' names, which Claude Code and the tool server write, are taken only in the shapes those write.

Why sudo with one launcher: it is already on the VM and already the way Boat's user works; the rule is one line that
`visudo` and `sudo -l` can check; sudo resets the environment and passes signals on, so the host stops Claude Code as
before; and every program the room runs descends from the launcher, so `no_new_privs` covers all of them. A daemon of
the room's own, started by systemd, would need a protocol of its own to pass input, output, signals and exit codes.

Without `CO_OP_MODE_ROOM_USER`, `--machine` runs everything as one user, as before; nothing sets it up that way.
Everywhere else, on people's own computers and in container mode, nothing changed.

The host takes newer builds from the relay by itself between turns, as `co-op-mode host` already does.

#### Who can reach what on the VM

| | `coop-host` (the app) | `coop-room` (Claude Code and its commands) |
|---|---|---|
| The room's seat, `config.json` | reads and writes | no |
| The host's environment, `host.env` | its own; systemd reads it to start the app | no |
| The app's data folder | its own | no |
| The app, `/opt/co-op-mode` | reads, and replaces when it updates | reads |
| The room's token, `room.env` | no; its git is handed it for one command at a time, through the launcher | reads: Claude Code needs it |
| `coop-room`'s home, `/workspace`, `/uploads` | only as `coop-room`, through the launcher | its own |
| sudo | the launcher, as `coop-room`; nothing else | nothing, and `no_new_privs` besides |
| The other's processes (signals, `/proc/<pid>/environ`) | through sudo, which passes on signals | no |

What a room's command can still reach: the room's token, which is in Claude Code's own environment, so it cannot be
hidden from what Claude Code runs. It opens only the model proxy, only for this room, and only up to this room's limit
in any 24 hours and the service's monthly limit, and, in a room whose repository goes through the GitHub App, the git
proxy for that repository: fetching all of it, and pushing to the room's own branch. It is replaced each time the VM is
set up, and stops working when the room is no longer hosted in the cloud. Besides that, the room's own conversation and
files, and what any program on the VM can see of others: the list of processes and their command lines, which hold no
secret.

### The model proxy

- Answers `POST /model/v1/messages` and `POST /model/v1/messages/count_tokens`, and `HEAD /model/api/hello` with an
  empty 200. Everything else is 404.
- The room token comes in `x-api-key` (or `Authorization: Bearer`). It is 32 random bytes, kept only as a hash,
  and maps to one room. A room's token is replaced whenever its VM is made, and can be revoked.
- Before forwarding: the token is known and not revoked; the room is still cloud-hosted; the room has spent less
  than its limit in the last 24 hours; the service has spent less than its monthly limit this calendar month (UTC).
  A refusal is an Anthropic-shaped `403 permission_error` with a plain sentence, which Claude Code shows and does
  not retry.
- Only `anthropic-version`, `anthropic-beta`, `content-type`, `accept` and `content-encoding` are passed on, plus the
  real `x-api-key` and a `user-agent` of its own. A compressed request body is read through to find the model, and
  passed on as it came. The body is passed on unchanged, and the answer is streamed back as it comes, with its status and
  `retry-after`, `x-should-retry`, `request-id` and `anthropic-ratelimit-*` headers.
- Spending is counted from the API's own `usage`: from the JSON answer, or from `message_start` and the last
  `message_delta` of a stream. Cache writes are priced by `cache_creation`'s split when the answer has it, and at the
  5-minute rate otherwise; web searches from `server_tool_use.web_search_requests`. A model the table does not
  know is priced at the dearest known model's rates and noted on the status page. `count_tokens` is free.
- Counts are kept in 5-minute buckets for the last 25 hours, per room, and per month, per room and in all, and
  written to disk after every request.
- A request is let through while the room is under its limit, so the requests already under way when the limit is
  reached can take it over by at most what they cost.
- Past a limit, a message still wakes the room's machine, and its turn fails with the limit's sentence, so the room
  is told why instead of waiting. That costs a few seconds of machine time and the 15 quiet minutes after.
- The room's machine never learns the operator's key, and the proxy never tells it: answers carry only the API's own
  status, body, `request-id`, `retry-after`, `x-should-retry` and `anthropic-ratelimit-*` headers. The app's host also checks its own limit, by Claude Code's
  cost figures, before each turn.

## What changed in the relay and the app (protocol 17)

Protocol 17 also brought rooms on OpenAI and taking part from a browser; `docs/openai.md`, under "In the protocol",
lists all three sets. Protocol 18 brought repositories through the GitHub App, which changed item 1 below for them;
"In the protocol (18)", under the GitHub App, lists it. Every change for rooms hosted in the cloud in 17:

1. `hello` with `room.create` takes `cloud: true`, to make the room hosted in the cloud. Refused with code `no_cloud` on
   a relay without a password for making rooms, or with no cloud service connected; the password is checked as before.
   A room on OpenAI is refused with `bad_settings` and `OPENAI_NO_CLOUD` (see below), and a room with a `workspace`
   with `bad_settings` and `CLOUD_NO_REPOSITORY` (from 18, `CLOUD_APP_ONLY` where the cloud service has the GitHub App);
   either way nothing is made. A later
   `settings.change` that would give a cloud room a `workspace` is refused the same, whoever sends it, the Cloud seat
   included, and nothing changes; taking one away is let through.
2. `HostState.cloud: true` marks the room's host as its machine in the cloud, and the `host` event has `cloud: true`
   when a room starts or stops being hosted in the cloud.
3. A new first message on `/ws`, `cloud.hello { v, secret, roomLimitUsd }`, from the cloud service. After it, the
   connection is the relay's cloud link: the relay answers `cloud.welcome { rooms, now }` and from then on sends
   `cloud.room { room }` when a cloud room is made or its state changes, and `cloud.gone { roomId }` when it is removed
   or stops being hosted in the cloud. The cloud service may send `cloud.ack`, `cloud.sleep`, `cloud.wake` and
   `cloud.fail { turnId, reason }`, each with `roomId`. A wrong secret is error `cloud_secret` and counts as a wrong
   guess. `CloudRoom` is `{ id, hostId, hostKey?, limitUsd, waiting, turn, online, asleep, lastAt }`; never the code.
4. A cloud room starts with a seat named Cloud, made by the relay with a random key, as its host, away. The machine's
   app cannot raise the host's limit (its `host.set` keeps the cloud service's), and its own `host.set { on: false }`
   only makes it away. A person's `host.set { on: false }`, or the owner removing the Cloud seat, ends cloud hosting:
   the seat is marked gone, so its key never gets back in.
5. While a cloud room is asleep, the relay grants nothing to its host, even if connected, and shows it away.
6. The saved room has `cloud: { memberId, key?, asleep? }`.
7. HTTP: `/app/version` has `cloud: true | false` (whether a room can be hosted in the cloud now) on a relay that was
   given a cloud secret, and is as before on one that was not.
8. The relay reads `CO_OP_MODE_CLOUD_SECRET` (at least 16 characters), from the environment only.

In the app, without a protocol change:

- A session that joins and finds the relay has it down as running a turn it knows nothing of (it restarted in the
  middle of one) ends that turn at once with "The computer running this turn restarted before the reply was finished".
  This helps every host, not only those in the cloud.
- `co-op-mode host --machine`, and `tools --machine-root <dir> --machine-bin <dir>` for its tool server. With
  `CO_OP_MODE_ROOM_USER` set, the host runs Claude Code and the room's commands as that user (see "The VM"). On a room's
  machine the host's log does not print its chat page's key.
- The start page offers "Host it in the cloud" when `/app/version` says `cloud: true`; `ui.create` takes `cloud`.
  While the cloud is picked, the start page hides the repository part, says `CLOUD_NO_REPOSITORY` in its place and
  sends no repository, and Settings in a cloud room says it in place of the repository controls.
  The room's page says where messages run and who pays in a cloud room, and Settings can end it, after asking.
  A seat in a browser offers it too, and the room's page, in the app and in a browser, and the watch page say the
  machine is asleep or waking in the same words (see "With a seat in a browser, and rooms on OpenAI" below).
- Claude Code's "API Error: 403 {…}" is shown as the API's own sentence, so a room reads the proxy's reason.

## With a seat in a browser, and rooms on OpenAI

This version also has a seat in a browser (`docs/host-mode.md`, "A seat in the browser") and rooms on OpenAI
(`docs/openai.md`). The cloud is what lets someone take part with nothing installed anywhere, so the three work
together this way:

- **Making a cloud room from a browser.** The browser's start page asks the relay's `/app/version`, as the app does,
  whether making a room needs the password and whether a room can be hosted in the cloud now (`cloud`, true or false,
  and nothing more about the cloud service). When it can, New room offers "Where its messages run": In the cloud, picked
  to begin with, or On a host, once someone with the app hosts it. While In the cloud is picked, the repository part
  offers only the GitHub App's way, where the relay's cloud service has the app, and is hidden otherwise, with the reason
  said in its place. The browser's `hello` then carries
  `create: { settings, password, cloud: true }`, exactly as the app's does, and the relay checks it by the same rules.
  The browser that made it is the room's owner, its messages run on the room's machine, and the room has a host from
  the start, so it never waits for someone with the app. If the cloud service has gone meanwhile, the relay's
  `no_cloud` sentence is shown and the page asks again.
- **A browser's messages in a cloud room** are ordinary messages to a room with a host: they keep their place in the
  line, they count in `CloudRoom.waiting`, and so a browser's message wakes a sleeping machine as anyone's does.
  Nobody is offered "Send it from my computer" on them, and the relay refuses a take in a room with a host.
- **The invitation.** The page's question to the relay, `peek`, is answered with `cloud: true` for a room whose host
  is its machine in the cloud (`peeked.cloud`, protocol 17, beside `peeked.host` and `peeked.provider`). The page then
  puts the browser first and says that the room is hosted in the cloud, so nothing is needed in a browser, and that the
  machine sleeps when the room is quiet and a message wakes it; while the host is away, that it is asleep at the
  moment and the first message wakes it. With the app, it says every message runs on the machine there, so the app
  alone is enough. Nothing more of the cloud is told: not the room's limit, its spending or its machine.
- **Asleep and waking.** The relay says only that the Cloud seat is the room's host and whether it is away. The pages
  read away with nothing waiting as asleep, and away with a message waiting as waking up, in the same words
  (`src/ui/cloud.ts`) on the room's page in the app and in a browser and on the watch page: the people list, Settings,
  the message box, the line of waiting messages, where a reply ran, and the log's line when the room starts or stops
  being hosted in the cloud.
- **Claude rooms only, for now.** A room's machine runs Claude Code; Codex there is not built ("Codex, later"). The
  relay refuses `cloud: true` with `provider: 'openai'` in one sentence, `OPENAI_NO_CLOUD`: "A room on OpenAI cannot
  be hosted in the cloud yet: the cloud runs Claude rooms only, for now." The start pages, the app's and a browser's,
  turn the cloud off when OpenAI is picked under "Runs on" and say that sentence under it; picking Claude again puts
  the choice back as it was. A room's provider never changes, so a cloud room never becomes a room on OpenAI. And on
  a room's machine, where everything that reads the room's words runs as the room's own user, the app does not run
  Codex at all: it would run as the host, which can read the seat. A host there refuses a room on OpenAI.

## The order of events

### Making a cloud-hosted room

1. On the start page, with a relay that says `cloud: true`, the person ticks "Host it in the cloud" (in a browser, keeps
   "In the cloud" picked) and starts the room. The app, or the seat in the browser, sends `hello` with
   `create: { settings, password, cloud: true }`.
2. The relay checks the password, that its cloud link is up, and that the room neither runs on OpenAI nor has a
   repository. It makes the room, then the Cloud seat (a `joined` and a `host` event, the host away), then seats the
   person, who is the owner.
3. It sends `cloud.room` with the room's id, its daily limit, its live state and the Cloud seat's key.
4. The cloud service records the room, writes the key to disk, and answers `cloud.ack`; the relay drops the key.
   No VM yet: nothing waits.

### Waking

1. Someone sends a message. The room has a host, which is away, so the message waits, as in any hosted room.
2. The relay's `cloud.room` says `waiting: 1, host: away`.
3. The cloud service, if fewer VMs than its cap are running (or one can be put to sleep to make room, see below),
   creates the room's VM (first time: create, then setup) or resumes it, and sends `cloud.wake`.
4. systemd starts the host. It joins by the room's id, with its seat, and says `host.set`. The relay grants it the
   waiting message.

### Running a turn

As in any hosted room. Claude Code calls the proxy with the room token; the proxy adds the key, forwards, streams
back, and counts. The reply goes to the relay as usual.

### Sleeping

1. Every 5 seconds the cloud service looks at each awake room. One with no turn running, nothing waiting, and no
   work for 15 minutes (`CO_OP_MODE_CLOUD_IDLE_MINUTES`) is asked to sleep: `cloud.sleep`.
2. The relay, if no turn runs, marks the room asleep and answers with its state. From now on it grants nothing to
   the cloud host, even if it is still connected. If a turn had just started, it answers so, and nothing changes.
3. Only when the relay says `asleep` does the cloud service stop the VM. Messages that come meanwhile wait, and wake
   it again as above, once the stop is done.

At the cap of VMs running at once, a room that needs waking may put another to sleep early: the one idle longest,
if it has been idle for at least a minute.

### A VM that dies in the middle of a turn

- The host's connection drops. The relay keeps the turn for up to 30 seconds, as it does for any host.
- The cloud service sees a running turn with its host away, asks Boat for the VM's state, and if it is not running
  sends `cloud.fail` with that turn. The relay ends the turn with: "The room's cloud computer stopped before the
  reply was finished, so nothing from this turn was saved. Send the message again." Nothing is run again by itself.
- If only the program died and systemd started it again, the new host joins, sees from the room that a turn of its
  own is running that it does not have, and ends it the same way (a change in the app that helps every host).
- The next message wakes the VM again; a VM in Boat's `error` state is resumed like a stopped one.

### The cloud service restarts

Its record is on disk. Before anything else it lists the VMs Boat has with its label and puts its record right:
VMs it had lost track of are adopted by their room label, VMs whose room it does not know are marked as orphans,
and records of VMs Boat no longer has are cleared. Only then does it connect to the relay; the relay's
`cloud.welcome` lists every cloud room with its state, and the room loop takes it from there. A VM that was being
made when it stopped is made again with the same idempotency key, and set up again (the setup is safe to repeat).
VMs keep running while the service is down; turns that run then still reach the proxy once it is back, and those
attempted meanwhile fail as Claude Code fails on a network error.

### A room removed

- The relay removes a room nobody has used for 60 days, or every room made before `CO_OP_MODE_FORGET_ROOMS_BEFORE`.
  It sends `cloud.gone` if the link is up; if not, the room is missing from the next `cloud.welcome`.
- Anyone in a cloud room can stop using the host, as in any hosted room. In a cloud room that ends its cloud
  hosting for good: the relay takes the Cloud seat out of the room and sends `cloud.gone`.
- The cloud service revokes the room's token at once and deletes its VM. A room missing from `cloud.welcome` is
  treated as an orphan first, and deleted only after 24 hours of being missing, so that a relay that comes up empty
  by mistake does not cost every room its files at once.

### A VM that Boat removed

After 14 days stopped, Boat may delete a VM's disk. On the next wake, the resume fails; the cloud service makes a
new VM and sets it up. The room's conversation, its line and its tab are on the relay, so what is lost is what only
the machine had: installed packages and the like, and Claude Code's local copy of the session, which it gets again
from the relay. A room whose repository goes through the GitHub App has its committed files on its branch too.

## Repositories through the Co-op Mode GitHub App (protocol 18)

Built on the branch `github-app`, 6 December 2026, and tested against a stand-in for GitHub (below). Nothing here has run
against the real GitHub.

### In short

A repository room can reach its repository in one of two ways, which the room's Settings show and anyone in the room
can change, by the room's usual rules for settings:

- **Everyone pushes with their own access.** As it always was: git on each computer signs in by itself, so everyone who
  runs messages needs permission to push. The default, and the only way on a relay whose cloud service has no GitHub App.
- **Through the Co-op Mode GitHub App.** The operator's GitHub App reaches the repository, and the cloud service's
  **git proxy** fetches and pushes for the room, with a token GitHub makes for the app, for that one repository. Nobody
  in the room needs access of their own: their app reaches the proxy with a short-lived **pass** from the relay. A
  room's machine in the cloud reaches it with its **room token**. This is the only way a room hosted in the cloud has a
  repository at all.

```
 someone in the room              relay                         cloud service                       GitHub
  app: git with a pass  -------------------------------------->  /git/<room>/<owner>/<repo>.git  ---> github.com/<owner>/<repo>.git
       (asked of the relay: git.pass) <-- signs passes --|       checks the pass or room token,      with an installation token
                                         (HMAC, from the |       the room's grant, the refs pushed;  for that one repository,
                                          cloud secret)   |       counts bytes                        read or contents-write
  room's VM: git as coop-host, credential from the launcher, as coop-room (room.env) --^
                                                                  ^
  a person's browser: /github/start?ticket --> GitHub sign-in --> /github/callback: user token checks push access,
                                                (and install)     JWT checks the installation; grant -> relay (cloud.grant)
```

Installing the app on a repository only says that the app may reach it. It does not say who may use it through Co-op
Mode. So whoever gives a room a repository through the app first **signs in with GitHub**, and the cloud service checks,
with that person's own user token, that they can push to it. The result is a **grant**: this room may reach this
repository, through this installation, because this GitHub account said so, at this time. The relay records on the
room's settings that the repository goes through the app, and who connected it, so everyone sees it. It holds no GitHub
credential, before or after.

### Who can reach what

| | The relay | The cloud service | A member's app | A room's VM: `coop-host` | A room's VM: `coop-room` |
|---|---|---|---|---|---|
| The app's private key and client secret | no | yes, read once at start and taken out of its environment | no | no | no |
| An installation token | no | made per request, kept in memory under 40 minutes | no | no | no |
| A person's user token | no | in memory for one sign-in's checks, then dropped | no | no | no |
| The grant (room, repository, installation, GitHub account) | the repository and the account, on the room's settings | yes, in its record | the repository and the account, as the room shows them | as the room shows them | as the room shows them |
| A pass | makes it, keeps none | checks it, keeps none | its own, in memory, given to git per command | none | none |
| The room token | never | its hash | never | asked of the launcher by git, per command | reads it in `room.env` |

### The git proxy

On the cloud service, beside the model proxy, only when the GitHub App is set up:

```
GET  /git/<room id>/<owner>/<name>.git/info/refs?service=git-upload-pack | git-receive-pack
POST /git/<room id>/<owner>/<name>.git/git-upload-pack
POST /git/<room id>/<owner>/<name>.git/git-receive-pack
```

- **The credential** comes by HTTP Basic (the password; git's credential helper fills it in) or as a bearer token. With
  none, the answer is 401 with `WWW-Authenticate: Basic`, so that git asks its helper. A credential that came and opens
  nothing is refused with 403 and a sentence, which git shows as `remote: Co-op Mode: ...`.
- **Which credentials open what.** A pass opens git for the room it names, until it runs out. A room token opens git
  for its own cloud room, for as long as it opens the model proxy. Either way the room has to be the one in the address,
  the room has to have a grant, and the repository in the address has to be the grant's (GitHub's names, without regard
  to case). Anything else is refused, in a sentence.
- **Upstream**, the request goes to `https://github.com/<owner>/<name>.git/<the rest>`, with `Authorization: Basic
  x-access-token:<installation token>`, and git's own `Content-Type`, `Accept`, `Accept-Encoding`, `Content-Encoding`,
  `Git-Protocol`, `Content-Length` and `User-Agent`. Nothing else of the request goes on. The answer comes back with its
  status and its `Content-Type`, `Content-Encoding`, `Content-Length` and cache headers. A 401, 403 or 404 from GitHub on
  `info/refs` is said as a sentence of the proxy's own ("GitHub refused the Co-op Mode GitHub App's access to ..."), and
  the token is forgotten so that the next request makes a new one.
- **Installation tokens** are made with `POST /app/installations/{id}/access_tokens`, for that one repository by name
  (`repositories: [name]`) and with only the permission needed: `contents: read` to fetch, `contents: write` to push.
  GitHub's last an hour; one is used for at most 40 minutes, and never past ten minutes before GitHub's own end for it.
  Nothing here assumes a token's length or shape (GitHub has said the format changes from April 2026).
- **Pushes.** The ref updates at the start of a push (pkt-lines up to the first flush, after any `shallow` lines) are
  read before anything goes on to GitHub. A push is let through only if every ref it updates is the room's own branch,
  `refs/heads/co-op-mode/<room id>` or, for a room made before protocol 16, its branch under the name rooms had then
  (`OLD_ROOM_BRANCH_PREFIX` in `src/compat.ts`), and none of them deletes it. Otherwise the whole push is refused in git's own report (`unpack ok`, then `ng <ref> refused by
  Co-op Mode` for each, inside side-band 1 when git asked for it, with the full sentence on side-band 2 first), after
  the rest of the request has been read and dropped, so git prints `remote: Co-op Mode: Through the Co-op Mode GitHub
  App, this room can push only to its own branch, co-op-mode/<id>, and main is not it. Nothing was pushed.` and `!
  [remote rejected] HEAD -> main (refused by Co-op Mode)`. A signed push (`push-cert`) is refused. A push whose client
  did not ask for a report is refused with 403.
- **Forced updates of the room's branch are let through.** The app's own push needs them in two places: when the room's
  record of its files wins over a commit someone pushed to the room's branch by hand (`--force-with-lease` with the commit
  found there), and when it takes back a turn the relay did not accept (`--force-with-lease` back to where the branch
  was). Both name the commit they expect, and GitHub checks it. The room's branch is the room's own, everything on it is
  a copy of what the room's record names, and anyone in the room could already change every file on it with an ordinary
  push, so a force adds little. What it does add is said under "What a member can do with a pass".
- **Deleting the room's branch is refused**, so the app no longer deletes it when it takes back the room's first commit:
  through the app it leaves that commit on the branch, and the next turn's push replaces it without saying a stray commit
  was found.
- **Fetching reaches the whole repository**: every branch and tag the installation token can read. Git asks for objects
  by name, and nothing short of the repository's history could say which names lie on which branch, so the proxy does
  not try. Connecting a repository through the app shares all of it with the room.
- **Sizes.** A push may be up to 1 GB (GitHub's own limit is 2 GB); the part of it before the end of its ref updates up
  to 1 MB; a request to fetch (what git wants and has) up to 64 MB. The pack that comes back is streamed and not bounded.
  Bodies are streamed both ways.
- **Counted** per room for the status page: bytes pushed and fetched, pushes, and when it was last used. Written to the
  service's record with the rest.
- **Never logged:** a pass, a room token, an installation token or a user token. A refused push is logged with the
  room, the repository and the sentence.

### Passes

The relay and the cloud service already share a secret (`CO_OP_MODE_CLOUD_SECRET`). Each works out the same key from
it, `HMAC-SHA256(secret, "co-op-mode git pass v1")`, and a pass is

```
cmp1.<room id>.<member id>.<expiry, seconds, base 36>.<HMAC-SHA256(key, "<room id>.<member id>.<expiry>"), base64url>
```

- **Given** by the relay, in answer to `git.pass` on a member's own connection, only to a member who is in the room and
  not removed, not to a seat in a browser (it runs no git) and not to the Cloud seat (it has its room token), and only
  in a room whose settings say its repository goes through the app. With it comes the proxy's address for the room's
  repository.
- **Lasts** `GIT_PASS_MS`, ten minutes. The app keeps it in memory and asks for a new one when less than three minutes
  are left, or when the room's repository changes.
- **Checked** by the cloud service with nothing but the key and the clock: no list of members. So a member who is removed
  can use a pass they already hold until it runs out, ten minutes at most, and gets no new one.
- **Used** by the app for that room's repository address only, one git command at a time. git is given a credential
  helper in that command's own options (`-c credential.helper=` first, which sets aside every helper of the person's own,
  then one that prints the pass from that command's environment for `get` and nothing for `store` or `erase`), plus
  `http.followRedirects=false`, and `GIT_ASKPASS` and `SSH_ASKPASS` are left out of its environment. Nothing is written
  into anyone's git settings, and the pass is never on a command line. The app uses the address only if it is the
  proxy's for this room and this repository (`https`, or `http` to this computer for a test, ending in
  `/git/<room id>/<owner>/<name>.git`), so a relay cannot point someone's git anywhere else with it.

### Connecting a repository: the sign-in and the grant

1. Someone in the room picks **Through the Co-op Mode GitHub App** (on the start page, or in Settings), with the
   repository's address on GitHub. The page opens a window at once, while the click allows it. Their app, or their seat
   in a browser, asks the relay `github.start { repo, base, image }`.
2. The relay checks that they are in the room and the room may have that repository (the same rules as a change of
   settings: not a room on OpenAI; the branch and image valid), and answers with a **ticket**:
   `cmt1.<base64url JSON: room, member, repository, the room's branch, base, image, expiry, nonce>.<HMAC>`, signed with a
   second key made from the secret (`"co-op-mode github ticket v1"`), good for ten minutes, and the address
   `<cloud service>/github/start?ticket=...`, which the window goes to.
3. `GET /github/start` checks the ticket and shows what connecting means: everyone in the room can fetch the whole
   repository and push to the room's own branch, named. It goes on only by its form, so that a link someone else sent
   connects nothing by being opened. A ticket that does not check, or has run out, counts as a wrong guess.
4. `POST /github/start` takes the ticket, once (its nonce is kept until it would have run out). A sign-in begins: a
   random `state` and a random cookie, `coop_github`, `HttpOnly`, `SameSite=Lax`, `Path=/github`, `Secure` on https,
   kept for twenty minutes, whose hash the service keeps with the state. Then to GitHub's sign-in,
   `https://github.com/login/oauth/authorize?client_id=...&redirect_uri=<service>/github/callback&state=...`.
5. GitHub sends the person to `GET /github/callback?code&state`. The state has to be one this service gave, and the
   browser has to hold its cookie: a sign-in can be finished only in the browser that began it, so someone who gets a
   person to open GitHub's sign-in with a state of theirs gets nothing (if that person had already authorized the app,
   GitHub sends them straight back, which is why the cookie matters). A wrong state or cookie counts as a wrong guess.
6. The code becomes the person's user token (`POST https://github.com/login/oauth/access_token`, with the client
   secret). As the app, with a JWT, the service asks whether the app is installed on the repository
   (`GET /repos/{owner}/{repo}/installation`). If not, the person goes to the app's install page,
   `https://github.com/apps/<slug>/installations/new?state=...`; once installed, GitHub sends them back to the callback,
   with a new code (the app asks for the person's authorization during installation), and the steps repeat. The
   `installation_id` GitHub sends along is not trusted: the service asks GitHub itself.
7. With the user token: who they are (`GET /user`) and whether they can push (`GET /repos/{owner}/{repo}`,
   `permissions.push`). Someone who cannot see it, or can only read it, is told so, and nothing is connected. Then the
   token is dropped. It is never written down, and it runs out by itself within eight hours (the app makes expiring user
   tokens).
8. The grant is kept by the service, then sent to the relay, `cloud.grant { id, roomId, memberId, repo, base, image,
   login }`. The relay records it by the same rules as any change of the room's settings: the member who asked must
   still be in the room, no turn may be running if the repository changes, and the room carries on from its own branch
   where it has worked before. It answers `cloud.granted { id, ok, message? }`. If it refuses, or does not answer within
   15 seconds, the service drops the grant and the page says why. Otherwise the page says it is connected, and the room's
   page has already changed, for everyone: `settings` with `workspace.access: 'app'` and `workspace.grant: { login, at }`,
   and the log says "Sam gave the room a shared repository, garden, through the Co-op Mode GitHub App, signed in on GitHub
   as sam-gh". The JWT is signed with RS256 by `node:crypto`, `iss` the client ID, dated a minute back and good for nine
   minutes.

Changing the repository, or taking it away, follows the room's rules for settings, as before: anyone in the room. Keeping
a repository through the app while changing its starting branch or image keeps the grant. Giving the room a different
repository through the app needs a new grant: a `settings.change` that says `access: 'app'` for any other repository is
refused with `APP_NEEDS_GRANT`, and a `grant` sent by a client is never taken. When a room's repository stops going
through the app (taken away, changed, back to everyone's own access, or the room removed), the relay sends
`cloud.ungrant`, and the cloud service drops the grant. Each time the cloud service connects, the relay's
`cloud.welcome` lists the rooms whose repository goes through the app, and the service drops any other grant it holds.
A room that stops being hosted in the cloud keeps its grant: it belongs to the room, not its machine.

### Rooms hosted in the cloud

- The relay refuses a repository to a room in the cloud unless it goes through the app: when the room is made
  (`bad_settings`, `CLOUD_APP_ONLY` on a relay whose cloud service has the app, `CLOUD_NO_REPOSITORY` otherwise; a room is
  never made with a grant, which comes once it exists), and in any later change, whoever sends it. A cloud room's
  repository through the app may be taken away, or kept with another branch or image.
- The VM's setup writes `CO_OP_MODE_GIT_PROXY=<cloud service>/git` into the host's environment file when the service has
  the app. It is not secret. A machine set up before the service had the app is set up again the next time it wakes;
  until then its host refuses to reach a repository through the app, saying why.
- The host's git, as `coop-host`, in its own copy of the repository, reaches `<proxy>/<room>/<owner>/<name>.git` with a
  credential helper given in each command's options: `sudo -n -u coop-room -- /usr/local/libexec/co-op-mode/room
  --git-credential`. The launcher, as `coop-room`, reads `room.env`, and to `get` for the cloud service's own host (the
  one in `ANTHROPIC_BASE_URL`) and no other, prints `username=coop-room` and the room's token. It starts nothing and
  writes nothing. So the token is in no file but `room.env`, in no environment of the host's, and on no command line:
  git holds it for the one command. Running git itself as `coop-room` would have meant giving the room's user the host's
  copy of the repository, or running git as the host in a folder the room can change, which the design rules out.
- The setup's check now also asks the launcher, through the host's own way in, for a credential for the service's host,
  which must come, and for github.com, which must not.
- A room's machine can be woken for a room whose repository came after it was set up: the room's settings change, and
  its next turn clears what it worked on before and clones the repository through the proxy. The machine mode counts a
  removed "container" as missing until it is made again, which this needed.

### Rooms on people's own computers

- On a relay whose cloud service has the app, the start page and Settings offer the two ways, own access first. A room
  is made with no repository, and the repository is connected once it exists, through the sign-in. With the app,
  someone with no access to the repository at all fetches it and pushes the room's branch with their pass.
- Going back to everyone's own access is a change of settings like any other; the room keeps its commit, and its branch.

### What the relay learns, and what it says

- From the cloud service, once per connection: that it has the app, its own public address and the app's install link
  (`cloud.hello.github`). From each grant: the room, the member, the repository, the GitHub account and when.
- To anyone: `/app/version` says `github: { install: <link> }` while the cloud service is connected and has the app,
  `github: false` on a relay with a cloud secret otherwise, and nothing on a relay without one.
- To the room: the repository, that it goes through the app, and the GitHub account that connected it, with when, on
  the room's settings. The invitation's `peeked.app` says only that the room's repository goes through the app.
- Never: a GitHub credential of any kind, a user token, an installation token, or the app's key or secret.

### The pages

- **The start page**, in the app and in a browser, offers **How everyone reaches it** under the repository's address
  while the relay has the app: **Everyone pushes with their own access** (picked to begin with) and **Through the Co-op
  Mode GitHub App**. With the cloud picked, the first is off, with "A room hosted in the cloud pushes only through the app:
  its machine holds nobody's git sign-in." under it, and the second is picked; unpicking the cloud puts the choice back.
  Through the app, an address not on GitHub is refused on the page: "Through the Co-op Mode GitHub App, the repository has
  to be on GitHub: an address such as https://github.com/owner/project." The hints under the repository say what each
  case needs. On a relay without the app, nothing changes.
- **Starting the room** with the app picked opens a window for GitHub at once (where the browser refuses, the room's
  page offers the link instead), makes the room with no repository, and sends the window to the cloud service's page.
  The room's page shows a strip while it waits: "Connecting octo/garden through GitHub, in the window that opened...",
  with **Start again** (a new window and a new ticket) and **Stop waiting**, or why nothing was connected, and goes away
  when the room's settings change to it.
- **Settings** says how the repository is reached, under its address: "Through the Co-op Mode GitHub App, connected on
  6 December by the GitHub account sam-gh. Everyone in the room fetches it and pushes to the room's branch through the
  app, with no access of their own." or "Everyone pushes with their own access: git on each computer signs in by itself." Changing
  the repository offers the same two ways, and the button says **Connect through GitHub** for a new one through the app.
  In a room hosted in the cloud, only through the app.
- **The cloud service's pages** for the sign-in (`/github/start`, `/github/callback`) are in the room's look, with no
  script, a content security policy that allows only their own stylesheet and forms to the service and on to GitHub,
  and `no-referrer`. They say each outcome in a sentence: connected; GitHub was not given permission; the account cannot
  see the repository, or can read but not push; the app is not on the repository (with the install link again); the
  link has run out or was used; the sign-in was begun in another browser; the relay could not be reached; and the
  relay's own refusals.
- **The room's header, the watch page and the log** say "through the GitHub App" where the repository is named, and the
  log says who connected it. **The invitation** says that nobody needs access of their own to the repository.
- **The status page** says whether the app is on, with its name, ID and link, and lists the rooms whose repository goes
  through it, with who connected each, what was pushed and fetched, and when.

### In the protocol (18)

`PROTOCOL_VERSION` is 18. An app or a relay that speaks 17 is told to update, as for every change. What changed, all of
it for this:

1. `WorkspaceSettings.access`, `'app'` or left out (everyone's own access), and `WorkspaceSettings.grant`,
   `{ login, at }`, set by the relay only. `parseSettings` takes `access: 'app'` only for a repository on GitHub, and never
   takes a `grant`.
2. A `settings.change` that says `access: 'app'` is refused with `bad_settings` and `APP_NEEDS_GRANT` unless it keeps the
   room's repository through the app as it is; the grant is then kept. A `hello` that makes a room with `access: 'app'` is
   refused the same.
3. `CLOUD_NO_REPOSITORY` is lifted for a repository through the app. A room in the cloud is refused any other repository
   with `CLOUD_APP_ONLY` on a relay whose cloud service has the app, and with `CLOUD_NO_REPOSITORY`, as before, on one that
   has not.
4. A `settings` event whose change is only how the repository is reached carries `workspace` in `before` and `after`,
   and `workspaceRev` (the commit the room is at, unchanged), so no copy of the room loses it.
5. New messages from a member: `github.start { id, repo, base?, image? }`, answered `github.start { id, url, repo,
   expiresAt }` or `{ id, refused }`; and `git.pass { id }`, answered `git.pass { id, url, pass, expiresAt }` or
   `{ id, refused }`.
6. The cloud link: `cloud.hello.github { url, install }`; `cloud.grant { id, roomId, memberId, repo, base, image, login }`
   from the cloud service, answered `cloud.granted { id, ok, message? }`; `cloud.ungrant { roomId }` from the relay; and
   `cloud.welcome.grants [{ roomId, repo }]`.
7. `peeked.app`, there when the room's repository goes through the app.
8. `/app/version` has `github`, `{ install }` or `false`, on a relay that was given a cloud secret, and is as before on
   one that was not.

In the app, without a protocol change: the git proxy's address and the pass, per command, for a room through the app;
the start page's and Settings' choice, the window for GitHub and the strip; and on a room's machine, `CO_OP_MODE_GIT_PROXY`
and the launcher's `--git-credential`.

### The operator's setup, for the GitHub App

The app is registered already, as `co-op-mode` (its public page is https://github.com/apps/co-op-mode; App ID 6093455 and
Client ID `Iv23limD9583hRYQzrNq` are used here only as examples: read your own on the app's page). In this order:

1. **Check the app's registration**, on GitHub, under Settings, Developer settings, GitHub Apps, `co-op-mode`, General:
   the callback URL is `https://<cloud service>/github/callback` (for this operator,
   `https://co-op-mode-cloud.onrender.com/github/callback`); **Expire user authorization tokens** is on; **Request user
   authorization (OAuth) during installation** is on; device flow is off; the webhook is off; and under Permissions &
   events, Repository permissions, **Contents** is read and write and **Metadata** read-only, and nothing else. Check
   where it can be installed, too: a public app (**Any account**) lets people connect repositories of their own
   accounts and organizations; a private one (**Only on this account**) keeps it to the operator's own. The cloud
   service needs nothing more of GitHub.
2. **Make a client secret.** On the same General page, under Client secrets, **Generate a new client secret**. GitHub
   shows it once: keep it in a password manager until step 4.
3. **Make a private key.** On the same page, under Private keys, **Generate a private key**. GitHub downloads a `.pem`
   file (PKCS#1, `-----BEGIN RSA PRIVATE KEY-----`). It is the app's most valuable secret: anyone with it can act as the
   app on every repository it is installed on.
4. **Put all five on the cloud service at once**, in Render's dashboard, `co-op-mode-cloud`, Environment. A cloud
   service that has some of them and not all refuses to start, and says which are missing, so add them together:
   - Secret Files, **Add Secret File**: named `github-app.pem`, with the whole contents of the `.pem` file;
   - `GITHUB_APP_PRIVATE_KEY_FILE` = `/etc/secrets/github-app.pem` (or, in place of the file, the key's contents in
     `GITHUB_APP_PRIVATE_KEY`; line breaks written as `\n` are taken);
   - `GITHUB_APP_CLIENT_SECRET` = the secret from step 2;
   - `CO_OP_MODE_GITHUB_APP_ID` = the App ID (for example `6093455`), `CO_OP_MODE_GITHUB_CLIENT_ID` = the Client ID (for
     example `Iv23limD9583hRYQzrNq`), and `CO_OP_MODE_GITHUB_APP_SLUG` = `co-op-mode`. These three are not secret.

   Then delete the `.pem` file from your computer, or keep it only in a password manager. The service reads the key and
   the client secret once, when it starts, and takes both out of its environment. Never put either on the relay, a VM or
   anyone's computer: nothing there needs them.
5. **Deploy the relay and the cloud service from this version**, one after the other: both speak protocol 18, and each
   turns the other's 17 away until both are deployed (the cloud service tries again by itself). The relay needs no new
   setting: it has `CO_OP_MODE_CLOUD_SECRET` already.
6. **Check.** The cloud service's log says "The GitHub App co-op-mode is set up: rooms can reach their repository through
   it, at https://.../git." (a bad key stops it with "The GitHub App's private key could not be read"), and the relay's
   says "Its GitHub App is set up: a room can reach its repository through it." The relay's `/app/version` has
   `"github": {"install": "https://github.com/apps/co-op-mode/installations/new"}`, and the status page says **GitHub App
   on**. Then, in a room, connect a test repository through the app, as someone who can push to it: GitHub's sign-in, its
   install page if the app is not on it yet, then "Connected". Send a message that changes a file: the commit is on
   `co-op-mode/<room id>` on GitHub, and the status page lists the repository with one push. If GitHub refuses the app (a
   wrong client ID or secret, or another app's key), the sign-in page says what GitHub said.

To stop using the app, unset all five and deploy again: rooms through the app then cannot fetch or push, and their
Settings can move them back to everyone's own access. To change the key, generate a new one on GitHub, replace the secret
file, deploy, and delete the old key on GitHub. The same for the client secret.

### What a member can do with a pass

Anything their app does: fetch the whole repository, and push to the room's own branch, which they could do anyway as a
member (each turn of theirs ends with such a push). Concretely, with the pass from their app and git by hand, they can:

- read every branch and tag of the repository, and keep what they read, as anyone with the room's repository through
  the app can, and as the room's files show them anyway, in part;
- push any commit to the room's branch, including one that is not a fast forward, which can make the commit the room's
  record names unreachable on GitHub for a while: the room's next turn then says "the repository no longer has it"
  until someone pushes it back (it is still in every member's copy that fetched it, and in the room's VM). Everyone in
  the room can see the branch, and the room's log names whose turns made each commit;
- for up to ten minutes after they are removed from the room, still do these.

They cannot push to any other branch or tag, delete the room's branch, reach another repository, or reach anything on
GitHub but git for that repository. A room's own commands in the cloud can do the same with the room's token, which they
can read (see "What a room's command can still reach"), for as long as the room's machine has that token.

## Money

### Boat, for a small group

| | small | default |
|---|---|---|
| An hour awake | $0.018 | $0.036 |
| A room used 3 hours a day, with a 15-minute tail each time, 30 days (about 100 hours) | $1.80 | $3.60 |
| Five such rooms | $9.00 | $18.00 |
| One room awake all month (720 hours) | $12.96 | $25.92 |

The $20 plan pays back as VM time, so for these figures Boat costs **$20 a month**, flat. Stopped VMs, their disks for
14 days and Boat's automatic snapshots are free. Saved snapshots are not used. Each wake is one "start": the $20 plan
includes 12 a minute, 60 an hour and 200 a day.

### Render

The cloud service is a second web service, like the relay: $7 a month for the smallest paid instance, and a disk at
$0.25 per GB a month (1 GB is plenty). ([render.com/pricing](https://render.com/pricing))

### The model

This is most of it, and the limits are what bound it. At Opus 5.5's prices, a turn in a conversation of 100,000
tokens costs about $0.20 when the cache is warm and $0.70 cold (`docs/host-mode.md`, "Money"). The defaults, $5 a
room in any 24 hours and $50 a month in all, allow roughly 70 to 250 such turns a month across all rooms.

## Setting it up (the operator)

1. **Boat.** Make an account at boat.dev and pick a plan (the $20 plan is enough for a few rooms). Do **not** connect
   any AI keys or GitHub to the Boat account: Boat would make them reachable from every sandbox, and the cloud
   service needs neither. Make an API key: `boat api-key create` (or in the dashboard). A key with the `ci` preset
   is enough: it may create, resume, stop and delete the sandboxes it made, and run commands in them.
2. **An Anthropic API key.** Make one in the Console, in a workspace of its own, and give that workspace a monthly
   spend limit as well. It is the key every cloud room spends.
3. **A shared secret.** Make a long random string, for instance `openssl rand -hex 32`. It goes on the relay and on
   the cloud service, and on nothing else.
4. **The relay.** Set `CO_OP_MODE_RELAY_PASSWORD` if it is not set (only people with it can make cloud rooms) and
   `CO_OP_MODE_CLOUD_SECRET` to the secret. Restart the relay.
5. **The cloud service.** Apply the `co-op-mode-cloud` service in `render.yaml` (or run `co-op-mode cloud` anywhere
   that has a public HTTPS address and a disk). Set its secrets in the dashboard: `CO_OP_MODE_CLOUD_SECRET`,
   `ANTHROPIC_API_KEY`, `BOAT_API_KEY`, `CO_OP_MODE_CLOUD_STATUS_PASSWORD`. Set `CO_OP_MODE_CLOUD_RELAY` to the relay's
   address and `CO_OP_MODE_CLOUD_URL` to the cloud service's own public address.
6. **Limits.** Choose `CO_OP_MODE_CLOUD_ROOM_LIMIT` (dollars a room may spend in any 24 hours, default 5),
   `CO_OP_MODE_CLOUD_MONTHLY_LIMIT` (dollars in all each calendar month, default 50), `CO_OP_MODE_CLOUD_MAX_VMS`
   (VMs awake at once, default 3) and `CO_OP_MODE_CLOUD_IDLE_MINUTES` (default 15).
7. **Check.** Open `<cloud service>/status`, sign in with any user name and the status password. It should say the
   relay is connected. The relay's log says "A cloud service connected". Make a room with "Host it in the cloud"
   ticked and send a message: the status page shows its VM being made, then awake.
8. **Repositories through the GitHub App**, if you want them: the steps are under "Repositories through the Co-op
   Mode GitHub App", "The operator's setup, for the GitHub App". Without them, rooms in the cloud only talk, and rooms on
   people's own computers reach repositories with everyone's own access, as before.

Every setting the service reads is listed in the README, under "Hosting rooms in the cloud".

## Codex, later

The proxy is the place for it. It will need: a route `/model/openai/v1/responses` that takes the room token from
`Authorization: Bearer`, forwards to `https://api.openai.com/v1/responses` with the operator's OpenAI key, streams
back, and counts from the Responses API's `usage` (`input_tokens`, `input_tokens_details.cached_tokens`,
`output_tokens`) with OpenAI's prices; a second key setting, `OPENAI_API_KEY`; and, in the VM, a user-level
`~/.codex/config.toml` with a `[model_providers.coop]` block (`base_url` = the proxy, `env_key` = a variable holding
the room token, `wire_api = "responses"`), since Codex does not read `OPENAI_BASE_URL` by itself and a repository's
own `.codex/config.toml` may not set providers. The VM setup writes files the same way for it. `src/cloud/proxy.ts`
has one upstream, Anthropic, behind a small table, so the second goes beside it.

## Security

- **What the cloud service holds:** the operator's Anthropic key and Boat key (environment variables, read once
  and removed from the process's environment), the status password, the relay secret, each cloud room's id and the
  Cloud seat's key, the hashes of the room tokens, spending, and VM ids. With the GitHub App, also the app's private key
  and client secret (read once and removed the same way), installation tokens in memory, each for under 40 minutes,
  a person's user token in memory for the few seconds of one sign-in's checks, and the grants: room, repository,
  installation, GitHub account. Never a room's code, and never a GitHub token on disk.
- **What a VM holds:** the room's token, the Cloud seat's key, and the room's conversation and attached files as the
  host downloads them, and a repository room's files. Never a GitHub token: it pushes through the git proxy with its
  room token. Commands that other people
  asked for, or that a web page steered, run there, as `coop-room`, which cannot read the seat's key, the host's
  environment or the app's data, cannot use sudo and cannot become `coop-host` or root (see "Who can reach what on the
  VM"). What they can reach, and so may leak, is the room's token, the conversation and the room's files. A leaked token
  spends at most the room's limit in a day, only on the model, and stops at once when the room's token is replaced (each
  new VM, and each time it is set up again) or the room ends. A leaked seat key would let someone outside connect to the
  relay as the room's host: read the room's messages and post replies as if from Claude. That is why the room's commands
  cannot reach it.
- **Who can reach what:** anyone can reach the proxy, and it does nothing without a room token. The git proxy does
  nothing without a pass or a room token, for a room with a grant, and its repository. The sign-in pages do nothing
  without a ticket the relay signed, and finish only in the browser that began them. The status page needs its
  password, has a strict content security policy, runs no script, and shows no codes, keys or tokens. The relay's cloud
  link needs the shared secret. The VMs accept no connections from outside (Boat's inbound `boat-only`).
- **What the relay holds:** the shared secret, and, only until the cloud service acknowledges it, the Cloud seat's
  key. Never a model key: the room token and the operator's key never pass through it. Never a GitHub credential:
  it signs passes and tickets with a key made from the shared secret, and keeps neither.
- **The GitHub App's side** is under "Repositories through the Co-op Mode GitHub App": "Who can reach what", "What a
  member can do with a pass", and what each sign-in checks.

## What is built, and how it is tested

Built, in `src/cloud/` and the files named above: the relay link, the room loop (provisioning, wake, idle sleep,
eviction at the cap, crash detection, removal, orphans, reconciling on start), the Boat provider, the model proxy with
per-room tokens and the room's and the month's limits, prices, the persistent record, the status page, the
`co-op-mode cloud` command, and the machine mode for repository rooms. And for the GitHub App: the app's client
(`src/cloud/github.ts`), the git proxy (`src/cloud/gitProxy.ts`), the sign-in (`src/cloud/signIn.ts`), passes and
tickets (`src/passes.ts`), the relay's side (`src/relay/server.ts`, `src/relay/room.ts`), the app's routes to the proxy
(`src/client/workspace/gitAccess.ts`) and the pages.

Tests, none of which need Docker, Boat or a key:

- `test/cloud.test.ts`: prices against the published table; the 24-hour and monthly counts; the proxy (real key put on,
  token stripped, stream passed on and counted, plain answers counted, gzip bodies, 401 without a room token, 404 for
  every path but the model API, 403 past the limit, the room reads the proxy's sentence); the Boat client against the
  fake Boat (made with `noEnv`, idempotent, secrets in env and stdin never in Boat's history, stop, start, extend,
  delete, a wrong key); the relay's side (password and link needed, the Cloud seat, the key handed over then dropped,
  sleep, wake, a fail, the machine's own `host.set off`, ending the room for good, no model key in anything the relay
  received); the cap on machines awake at once, with eviction; the status page's policy and contents.
- `test/machine.test.ts`: a repository room on "the machine itself", in a folder standing for `/`: files in
  `/workspace`, uploads in `/uploads`, one commit per turn, files kept across a stop, a new machine starts from the
  branch, and the host's variables kept out of the room's commands. And the same machine as the room's own user,
  through the real launcher script and a stand-in for sudo: every command, copy in and out, stream, background program
  and clearing goes through the launcher; commands run in `/workspace` with `no_new_privs` and nothing of the host's
  environment, not even the room's token; only `--model` gives the token; the launcher refuses a key from its caller.
- `test/cloudE2e.test.ts`: the whole thing, in about 12 seconds: a relay that hands out the app; the cloud service; a
  fake Boat whose machines download the app from the relay and run it as the room's host under a stand-in for systemd;
  the stand-in for Claude Code in each machine, calling the proxy; a fake model API that takes only the real key. A
  cloud room is made; a message makes and wakes its machine and runs through the proxy; spending is counted; the machine
  sleeps after the quiet period; a message wakes the same machine with its files; the cloud service is restarted while
  the machine is awake, finds it again and puts it to sleep; the machine is crashed in the middle of a turn and the turn
  ends within seconds with a plain reason, not run again; the next message starts it again; the room's limit refuses the
  next; no file, log, process environment or Boat command in any machine holds the real key, and no process of the
  host's holds even the room's token; the relay received neither the real key nor the room token. Then a second room,
  with a repository: the relay refuses it in `CLOUD_NO_REPOSITORY` with nothing made, so the room is made without one
  and the test gives the relay's own record of the room the repository directly, before its machine first wakes. Its
  machine is set up with its two users: its commands,
  run through the tool server, run as `coop-room`, fail to read the seat and the host's environment, to list the app's
  data folder and to use sudo; one plants a link to the seat among the files Claude shares, and only the file Claude
  shared comes out; the turn runs through the proxy, its commit reaches the room's branch (a `file://` repository, which
  needs no credential; `test/githubCloud.test.ts` has the real way, through the GitHub App), its shared file and its
  session reach the relay, and the seat's key is in nothing the room or the relay holds. A stolen token reaches nothing
  but the model API, for its own room, not the status page or the relay; ending the room deletes its machine and its
  token stops working.
- `test/cloudCombined.test.ts`: the cloud with a seat in a browser and rooms on OpenAI. The words for asleep, waking and
  awake, and where a reply ran, as the room's page and the watch page use them; a browser's message in a cloud room
  counted for waking and never offered to take, and the relay refusing a take there; Settings and the tab in a cloud
  room, in the app and in a browser; a browser's New room offering the cloud only while the relay can, the password
  asked for, the refusal once the cloud service has gone, and what `/app/version` tells a page; a room on OpenAI refused
  in the cloud in one sentence, with nothing made; a room in the cloud refused a repository in one sentence, when it is
  made (by a browser and by hand) and in a later change (from a browser, from anyone in the room and from the Cloud
  seat), with nothing made or changed, and given one once it is no longer hosted in the cloud; the start pages hiding
  the repository part while the cloud is picked and sending none; Settings in a cloud room; `peeked.cloud` and the
  invitation's words; and end to end, on the stand-in Boat and model API as above, a browser seat that makes a cloud
  room behind the relay's password, sends, gets a reply from the room's machine through the proxy, sees it sleep, and
  wakes the same machine with a later message. The end-to-end part is skipped on Windows, as `test/cloudE2e.test.ts` is.

- `test/github.test.ts`, for the GitHub App, against a stand-in for GitHub (`test/fixtures/fakeGitHub.ts`) that checks
  the app's JWT against a key pair the test makes, makes installation tokens for the repositories and permission asked,
  turns codes into user tokens, says what each person can do in each repository, shows a sign-in page and an install
  page, and serves git by git's own `http-backend` over bare repositories, for installation tokens only. Real git goes
  through the real proxy. Passes and tickets made, read, and refused when forged, run out, of the other kind or for
  another room; the ref updates of a push read, and only the room's branch let through; GitHub addresses, and a `grant`
  never taken from a client; the sign-in: the start page, its form, a callback from another browser or with a wrong
  state refused, a ticket used twice refused, someone who can only read refused both before and after the app is
  installed, the install page and back, the grant recorded by the relay for the member who asked, and no user token in
  any file, log or message; git through the proxy: a member with no GitHub account clones, fetches every branch, pushes
  the room's branch, forces it with a lease, and is refused, in git's own words and with nothing reaching GitHub, a push
  to `main`, a tag, two refs with one not the room's, a delete, another repository the app is installed on, a forged
  pass, one run out and another room's, and no pass at all; a seat in a browser given no pass; a removed member's pass
  working until it runs out and refused after, with no new one given; the grant dropped when the repository is taken
  away, with the proxy refusing and the relay giving no pass; installation tokens made for the one repository and the
  one permission, kept and replaced; no token or pass in any log, record or message; bytes and pushes counted. A room on
  people's own computers through the app, where someone with no access takes a turn that commits through the proxy, on
  the machine mode, with the pass in no file, and the room going back to everyone's own access keeping its commit. The
  relay's rules: no room made with `access: 'app'`, a room in the cloud refused any other repository, a client refused
  `access: 'app'` for any repository but the one granted, the grant kept across a change of image, `peeked.app`, and a
  stray grant dropped at the next welcome. Without the GitHub App, everything as before: `/app/version`, no `/git` or
  `/github`, the relay's refusals, the host's environment, and a cloud room refused in the sentence it always was.
- `test/githubCloud.test.ts`: a room hosted in the cloud, with its repository through the app, end to end on the stand-ins
  for GitHub, Boat and the model API: the room made in the cloud, the repository connected through the sign-in and the
  install page, a message that makes the machine, which clones through the proxy, runs a command as `coop-room`, and
  pushes its commit to the room's branch on the stand-in GitHub, with the room's token from the launcher: the host's
  environment file names the proxy and holds no token, no file of the host's, no setting of its copy of the repository
  and no environment of its processes holds the token, and no installation token reaches the machine, the relay or a
  log. The token opens the proxy for its own room only, and ending the room's cloud hosting stops it, while the room
  keeps its grant. Skipped on Windows. Run as root and as anyone else, with the machine's users kept apart either way.

The fake Boat's machines are folders on the computer running the tests, so their two users are kept apart in one of
two ways (`test/fixtures/fakeMachine.cjs`). Run as root, `coop-room` is a real user id of its own and the kernel refuses
it the host's files; `coop-host` runs as root with every capability gone but the two that switching user needs,
standing in for set-user-ID sudo, so the kernel refuses it the room's files too, and a host that read them directly
fails the test. Run as anyone else, as GitHub's runners do, everything is one user, and the separation is modeled:
`chown` records owners, and the machine's `cat` and `ls` refuse what those owners and the files' real modes close to the
reader. In both, the fake's sudo follows the rules the setup wrote, and refuses whatever runs with `no_new_privs`, as
sudo does. The test says which way it ran.

The setup's commands were also run for real, twice over, on a throwaway copy of an Ubuntu 24.04 machine (a private
mount namespace over this computer's own root, as root, with a `user` given passwordless sudo as Boat's is): real
`useradd`, `usermod`, `passwd`, `visudo`, `sudo` and `setpriv`. Everything but the last step, which needs systemd,
passed, and the unit it writes passed `systemd-analyze verify`. Through the launcher the room's programs got exactly the
environment above and were refused the seat, the host's environment, the data folder, `sudo`, `su` and writing the app;
the host was refused the room's folders and every sudo but the launcher. On an image made hostile on purpose, with
`coop-room` already in `sudo`, `adm` and `docker` and empty passwords on `root` and `user`, the setup took the groups away
and locked the passwords; with a sudo rule for everyone, or the host's user in another group, the check stopped it.

The screenshots of the start page, the room while its machine sleeps and wakes, and the status page were taken with
the built app, relay and cloud service, and the fake Boat running the built app as the host. So were those of a
browser making a room in the cloud, getting a reply, its machine asleep and waking again, the invitation to it, the
watch page, and both start pages turning the cloud off for a room on OpenAI. And, for the GitHub App, with the stand-in
for GitHub as well: a browser making a room in the cloud with a repository through the app, the cloud service's page,
the stand-in's sign-in and install pages, "Connected", the room with a reply that committed through the proxy, Settings
saying how the repository is reached, in a browser and in the app, the app's start page with the two ways and a
refusal on it, someone who can only read refused, the invitation, and the status page.

## What is not built yet

- Repositories anywhere but GitHub, through the cloud: the git proxy speaks to GitHub only, through the GitHub App. A
  room in the cloud on a relay whose cloud service has no app still only talks, and the relay, the start pages and
  Settings say so in `CLOUD_NO_REPOSITORY`, as before.
- Fetching less than the whole repository through the app (see "The git proxy": it cannot be done in the proxy).
- Revoking a person's user token at GitHub once it has been used to check them. It is dropped, and runs out by itself.
- Turning a room's git off from the status page, or listing passes given: there is nothing to list, by design.
- A room's own commands in the cloud are kept from the git proxy only as they are kept from the model proxy: they can
  read the room's token. A design where the machine's host asks the relay for a pass instead, held by `coop-host` alone,
  would keep them off it; it was not built, since the room's token was asked for here.
- Changing a cloud room's daily limit after it is made, per room. Today every room has the operator's limit.
- Actions on the status page (stop a VM, revoke a token, end a room). It only shows.
- Preview from outside the VM.
- Waking a VM ahead of time, or keeping a disk past Boat's 14 days with a saved snapshot.
- Codex (above).

## Not known yet

- Everything about GitHub here was read, not tried: it was built against GitHub's documented API, web flow and git over
  HTTPS, and tested against a stand-in that speaks them. In particular not tried: GitHub's own sign-in and install pages
  in a window opened from the room's page, with GitHub's own cross-origin rules; whether GitHub's git takes the proxy's
  requests exactly as `git http-backend` does (the proxy passes git's own headers and bodies through unchanged); the
  shape of GitHub's new tokens.

- Everything about Boat here was read, not tried: it was built against Boat's documented API and tested against a
  fake that speaks it.
- Whether Boat runs `command` through a shell, and whether `PATCH ttlSeconds` with `extendOnly` moves the auto-stop
  from now. The service sets a 3-hour auto-stop as a backstop and extends it while a room is busy.
- How Claude Code words a 403 from a gateway in its result. The app shows the proxy's sentence when it can find it.
- What Boat's image has that the setup does not look at: other set-user-ID programs or services that run as root, and
  what is in `user`'s home folder (with `noEnv`, Boat says, no keys). The setup checks the sudo rules and groups that
  matter and stops if they are wrong; it does not audit the rest of the image.
- Whether Boat's Node and Claude Code are where `coop-host` and `coop-room` can run them. Boat says both are installed
  system-wide; the setup checks that `coop-host` can run `node`, and a host whose `claude` cannot be found says so in
  its log and does not join.
