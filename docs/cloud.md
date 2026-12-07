# Co-op Mode in the cloud: a host for every room, with nothing installed

A design, and what of it is built on the branch `cloud-host`. 6 December 2026. Everything below is built and tested
against fakes, except what "What is not built yet" lists. Nothing here has run against Boat or a real key.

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
   `setpriv --no-new-privs`. It refuses variables named `ANTHROPIC_*` or `LD_*` from its caller.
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
   `CO_OP_MODE_ROOM_USER=coop-room`. It holds no token: the host has no model credential at all.
6. **The host's seat**, `/home/coop-host/.co-op-mode/config.json`, `coop-host`'s, mode 600.
7. **A check, on the VM itself, that the room is kept apart**, before the host starts. Each user must be in its own group
   only; `sudo -l -U coop-room` must say it may run nothing, and `sudo -l -U coop-host` list exactly the one rule
   above (an image whose sudo rules reach everyone fails here); and, through the host's own way in
   (`sudo -u coop-host sudo -u coop-room <launcher> ...`), the room's programs must run as `coop-room`, must fail to read
   the seat and the host's environment, to list the app's data folder and to use sudo, and Claude Code must get the
   room's token. Anything else stops the setup with what it found, and the host is not started.
8. **The service**, `co-op-mode-host`, written as Boat's guide does, with `User=coop-host`, `UMask=0077`, that
   environment file, and `node /opt/co-op-mode/co-op-mode.cjs host --machine --data /home/coop-host/.co-op-mode
   --relay <relay> --room <room id> --name Cloud --limit <dollars>`, `Restart=always`. Enabled, so it starts again
   whenever the VM is resumed. Stopping or restarting it ends everything the room started through it, since sudo keeps
   those in the service's control group.

`--machine` is the one new mode in the app: a repository room runs directly on the machine, in `/workspace`, instead
of in a Docker container. The VM is the sandbox. A room hosted in the cloud has no repository yet: the relay refuses one
until the git proxy is built ("What is not built yet"), so on a room's machine today every room only talks, and this
part is built and tested for when it can. With `CO_OP_MODE_ROOM_USER` set, the app runs as the host and does
everything the room's files see as the room's user, through the launcher (`src/client/workspace/roomUser.ts`):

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
| The room's token, `room.env` | no | reads: Claude Code needs it |
| `coop-room`'s home, `/workspace`, `/uploads` | only as `coop-room`, through the launcher | its own |
| sudo | the launcher, as `coop-room`; nothing else | nothing, and `no_new_privs` besides |
| The other's processes (signals, `/proc/<pid>/environ`) | through sudo, which passes on signals | no |

What a room's command can still reach: the room's token, which is in Claude Code's own environment, so it cannot be
hidden from what Claude Code runs. It opens only the model proxy, only for this room, and only up to this room's limit
in any 24 hours and the service's monthly limit; it is replaced each time the VM is set up, and stops working when the
room is no longer hosted in the cloud. Besides that, the room's own conversation and files, and what any program on the
VM can see of others: the list of processes and their command lines, which hold no secret.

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

`PROTOCOL_VERSION` is 17. Protocol 17 also brought rooms on OpenAI and taking part from a browser; `docs/openai.md`,
under "In the protocol", lists all three sets. Every change for rooms hosted in the cloud:

1. `hello` with `room.create` takes `cloud: true`, to make the room hosted in the cloud. Refused with code `no_cloud` on
   a relay without a password for making rooms, or with no cloud service connected; the password is checked as before.
   A room on OpenAI is refused with `bad_settings` and `OPENAI_NO_CLOUD` (see below), and a room with a `workspace`
   with `bad_settings` and `CLOUD_NO_REPOSITORY` ("What is not built yet"); either way nothing is made. A later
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
  to begin with, or On a host, once someone with the app hosts it. While In the cloud is picked, the repository part is
  hidden and the page says why in its place (see "What is not built yet"). The browser's `hello` then carries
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
from the relay. (Once a room in the cloud can have a repository, its committed files will be on its branch too.)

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
  Cloud seat's key, the hashes of the room tokens, spending, and VM ids. Never a room's code.
- **What a VM holds:** the room's token, the Cloud seat's key, and the room's conversation and attached files as the
  host downloads them (a repository room's files too, once a room in the cloud can have one). Commands that other people
  asked for, or that a web page steered, run there, as `coop-room`, which cannot read the seat's key, the host's
  environment or the app's data, cannot use sudo and cannot become `coop-host` or root (see "Who can reach what on the
  VM"). What they can reach, and so may leak, is the room's token, the conversation and the room's files. A leaked token
  spends at most the room's limit in a day, only on the model, and stops at once when the room's token is replaced (each
  new VM, and each time it is set up again) or the room ends. A leaked seat key would let someone outside connect to the
  relay as the room's host: read the room's messages and post replies as if from Claude. That is why the room's commands
  cannot reach it.
- **Who can reach what:** anyone can reach the proxy, and it does nothing without a room token. The status page needs
  its password, has a strict content security policy, runs no script, and shows no codes, keys or tokens. The
  relay's cloud link needs the shared secret. The VMs accept no connections from outside (Boat's inbound
  `boat-only`).
- **What the relay holds:** the shared secret, and, only until the cloud service acknowledges it, the Cloud seat's
  key. Never a model key: the room token and the operator's key never pass through it.

## What is built, and how it is tested

Built, in `src/cloud/` and the files named above: the relay link, the room loop (provisioning, wake, idle sleep,
eviction at the cap, crash detection, removal, orphans, reconciling on start), the Boat provider, the model proxy with
per-room tokens and the room's and the month's limits, prices, the persistent record, the status page, the
`co-op-mode cloud` command, and the machine mode for repository rooms, for when the relay lets a room in the cloud
have one.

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
  and the test gives the relay's own record of the room the repository directly, before its machine first wakes,
  standing in for the day the git proxy lets the relay allow it. Its machine is set up with its two users: its commands,
  run through the tool server, run as `coop-room`, fail to read the seat and the host's environment, to list the app's
  data folder and to use sudo; one plants a link to the seat among the files Claude shares, and only the file Claude
  shared comes out; the turn runs through the proxy, its commit reaches the room's branch, its shared file and its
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
watch page, and both start pages turning the cloud off for a room on OpenAI.

## What is not built yet

- Repository rooms in the cloud need a git credential to push. The VM holds none, by design. The plan is a git proxy
  in the cloud service, like the model proxy: the VM's git talks to `<cloud>/git/<room token>/...`, which adds the
  operator's (or the room owner's) GitHub token and lets a push through only to the room's own branch. Until then a
  room hosted in the cloud only talks: the relay refuses it a repository, when it is made and in any later change,
  whoever asks, with `bad_settings` and `CLOUD_NO_REPOSITORY`, "A room hosted in the cloud cannot work in a shared
  repository yet: its machine cannot push, so it only talks, for now." The start pages, the app's and a browser's,
  hide the repository part while the cloud is picked and say that sentence in its place, keeping any address typed
  for if a host is picked again, and Settings in a cloud room says it with no way to add one. The app's `--machine`
  repository mode is built and tested, for the git proxy to use.
- Changing a cloud room's daily limit after it is made, per room. Today every room has the operator's limit.
- Actions on the status page (stop a VM, revoke a token, end a room). It only shows.
- Preview from outside the VM.
- Waking a VM ahead of time, or keeping a disk past Boat's 14 days with a saved snapshot.
- Codex (above).

## Not known yet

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
