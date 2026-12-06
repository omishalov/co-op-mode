# Co-op Mode in the cloud: a host for every room, with nothing installed

A design, and what of it is built on the branch `cloud-host`. 6 December 2026. Everything below is built and tested
against fakes, except what "What is not built yet" lists. Nothing here has run against Boat or a real key.

## In short

A **cloud-hosted room** is a room whose host is a Linux virtual machine (VM) of its own, run by a third program,
the **cloud service** (`co-op-mode cloud`). The VM runs the room's turns with Claude Code, exactly as
`co-op-mode host` does on a person's computer today. The operator of the relay pays for the turns with their own
API key, which never leaves the cloud service. The VM sleeps when the room is quiet and costs nothing then.

```
 people (app, or later a browser seat)          relay (Render)                     cloud service (Render)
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

Made with `noEnv: true`, so Boat puts none of the account's secrets and no Boat key in it. The cloud service then
runs, through Boat's command API:

1. A setup script: checks Node and git, installs Claude Code if it is missing, downloads the app from the relay
   (`/app/co-op-mode.cjs`), makes `/workspace` and `/uploads` for repository rooms.
2. Writes two files, their contents on standard input (never in the command, which Boat keeps in its history):
   `~/.co-op-mode/config.json` with the host's seat key, and `~/.co-op-mode-cloud/host.env` with
   `ANTHROPIC_BASE_URL=<cloud service>/model`, `ANTHROPIC_API_KEY=<room token>` and
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Both readable by `user` only.
3. A systemd service, `co-op-mode-host`, written as Boat's guide does, that runs
   `co-op-mode host --relay <relay> --room <room id> --name Cloud --limit <dollars> --machine` with that
   environment and `Restart=always`. Enabled, so it starts again whenever the VM is resumed.

`--machine` is the one new mode in the app: a repository room runs directly on the machine, in `/workspace`,
instead of in a Docker container. The VM is the sandbox. Everywhere else the container mode is unchanged.

The host takes newer builds from the relay by itself between turns, as `co-op-mode host` already does.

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

`PROTOCOL_VERSION` is 17. Every change:

1. `hello` with `room.create` takes `cloud: true`, to make the room hosted in the cloud. Refused with code `no_cloud` on
   a relay without a password for making rooms, or with no cloud service connected; the password is checked as before.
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
- `co-op-mode host --machine`, and `tools --machine-root <dir>` for its tool server.
- The start page offers "Host it in the cloud" when `/app/version` says `cloud: true`; `ui.create` takes `cloud`.
  The room's page says where messages run and who pays in a cloud room, and Settings can end it, after asking.
- Claude Code's "API Error: 403 {…}" is shown as the API's own sentence, so a room reads the proxy's reason.

## The order of events

### Making a cloud-hosted room

1. On the start page, with a relay that says `cloud: true`, the person ticks "Host it in the cloud" and starts the
   room. The app sends `hello` with `create: { settings, password, cloud: true }`.
2. The relay checks the password, and that its cloud link is up. It makes the room, then the Cloud seat (a
   `joined` and a `host` event, the host away), then seats the person, who is the owner.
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
new VM and sets it up. The room's conversation, its line and its tab are on the relay, and a repository room's
committed files are on its branch, so what is lost is what was never committed: installed packages and the like,
and Claude Code's local copy of the session, which it gets again from the relay.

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
- **What a VM holds:** the room's token, the Cloud seat's key, the room's conversation as the host downloads it,
  and a repository room's files. Anything in it may leak: commands that other people asked for, or a web page
  steered, run there. A leaked token spends at most the room's limit in a day, only on the model, and stops at once
  when the room's token is replaced (each new VM) or the room ends. A leaked seat key lets someone into that one
  room as its host, which is what the VM could already do.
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
`co-op-mode cloud` command, and the machine mode for repository rooms.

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
  branch, and the host's variables kept out of the room's commands.
- `test/cloudE2e.test.ts`: the whole thing, in about 12 seconds: a relay that hands out the app; the cloud service; a
  fake Boat whose machines download the app from the relay and run it as the room's host under a stand-in for
  systemd; the stand-in for Claude Code in each machine, calling the proxy; a fake model API that takes only the real
  key. A cloud room is made; a message makes and wakes its machine and runs through the proxy; spending is counted;
  the machine sleeps after the quiet period; a message wakes the same machine with its files; the cloud service is
  restarted while the machine is awake, finds it again and puts it to sleep; the machine is crashed in the middle of a
  turn and the turn ends within seconds with a plain reason, not run again; the next message starts it again; the
  room's limit refuses the next; no file, log, process environment or Boat command in any machine holds the real key;
  the relay received neither the real key nor the room token; a stolen token reaches nothing but the model API, for its
  own room, not the status page or the relay; ending the room deletes its machine and its token stops working.

The screenshots of the start page, the room while its machine sleeps and wakes, and the status page were taken with
the built app, relay and cloud service, and the fake Boat running the built app as the host.

## What is not built yet

- A seat in the browser, so that nothing at all is installed. Another branch adds it; the relay part here works with
  any seat, and the start page has the one checkbox.
- Repository rooms in the cloud need a git credential to push. The VM holds none, by design. The plan is a git proxy
  in the cloud service, like the model proxy: the VM's git talks to `<cloud>/git/<room token>/...`, which adds the
  operator's (or the room owner's) GitHub token and lets a push through only to the room's own branch. Until then a
  cloud repository room can read a public repository but its pushes fail, and the turn says so.
- Changing a cloud room's daily limit after it is made, per room. Today every room has the operator's limit.
- Actions on the status page (stop a VM, revoke a token, end a room). It only shows.
- Running the room's commands as a second user in the VM, so that the room token and seat key are not readable by
  them. Today commands run as the same user, with the variables removed from their environment.
- Preview from outside the VM.
- Waking a VM ahead of time, or keeping a disk past Boat's 14 days with a saved snapshot.
- Codex (above).

## Not known yet

- Everything about Boat here was read, not tried: it was built against Boat's documented API and tested against a
  fake that speaks it.
- Whether Boat runs `command` through a shell, and whether `PATCH ttlSeconds` with `extendOnly` moves the auto-stop
  from now. The service sets a 3-hour auto-stop as a backstop and extends it while a room is busy.
- How Claude Code words a 403 from a gateway in its result. The app shows the proxy's sentence when it can find it.
