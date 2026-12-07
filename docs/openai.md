# Rooms on OpenAI, with Codex

What was found out about OpenAI's Codex CLI, and how a room on OpenAI uses it. 6 December 2026.

Everything here was read from Codex's own source and help, and most of it was also seen happen:

- **Codex:** `codex-cli 0.174.0`, installed with `npm i -g @openai/codex`.
- **Source:** <https://github.com/openai/codex> at the tag `rust-v0.174.0`, commit
  `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`. Paths below are under `codex-rs/` in that tree.
- **Tried:** the real Codex 0.174.0, run against a small stand-in for OpenAI's Responses API on the same
  computer (`-c model_provider=...` with a `base_url` on 127.0.0.1), with every other address sent to a dead
  proxy and no key in the environment. Codex was never signed in, OpenAI's API was never called, and no
  account was made. Where something was only read, and not seen, this says so.

## In short

- A turn in a room on OpenAI is one run of `codex exec --json`, with the message on Codex's input. A turn
  on a conversation that exists is `codex exec resume <thread id>`.
- The conversation moves between computers as Codex's own session file (its "rollout"), as the Claude
  Code session file does. It needs a few things taken out first; see below.
- Codex runs with no command line, no file writes, nothing of the person's own setup, and nothing that waits
  for an approval. It keeps its answer, web search on OpenAI's side when the room allows it, and pictures.
- Codex reports tokens, not dollars. On an API key the app works the dollars out from OpenAI's published
  prices and says it is an estimate. On a ChatGPT plan it shows tokens only.
- A host must be signed in with an API key. Codex takes a key only from a terminal, so Settings shows the one
  command to run, and then asks Codex how it is signed in. The app never sees the key.
- Not built: steering (Codex cannot take words during an `exec` turn), shared repositories, and subagents
  and workflows.

## Running a turn

The runner is `src/client/runners/codex.ts`. A turn is:

```
codex exec --json --skip-git-repo-check --ignore-user-config --ignore-rules
  --sandbox read-only -c approval_policy="never"
  -c include_environment_context=false -c include_permissions_instructions=false
  -c skills.include_instructions=false -c skills.bundled.enabled=false -c agents.enabled=false
  -c web_search="live" | "disabled"
  -c developer_instructions="<the room's instructions>"
  -c model_reasoning_effort="<effort>"
  --disable <feature> ...            each feature in the list below that `codex features list` names
  --model <model>
  --image=<file> ...                 one per picture
  [resume <thread id>]
  -                                  the message is read from Codex's input
```

Why each part is there:

| Part | Why | Where it comes from |
|---|---|---|
| `exec --json` | One JSON event a line on standard output. | `exec/src/exec_events.rs`, `exec/src/event_processor_with_jsonl_output.rs` |
| `-` and the message on input | `-i`/`--image` takes several values and swallowed a prompt given after it ("No prompt provided via stdin"). The message also never stands on a command line. | `exec/src/cli.rs`; seen |
| `--skip-git-repo-check` | The room's folder is not a git repository, and Codex refuses to run outside one without it. | `exec/src/cli.rs` |
| `--ignore-user-config` | The person's own `config.toml` is not loaded: their MCP servers, profiles, model providers and hooks stay theirs. `-c` values still apply. | `exec/src/cli.rs`; seen |
| `--ignore-rules` | The person's own execpolicy rules are not loaded. | `exec/src/cli.rs` |
| `--sandbox read-only`, `approval_policy="never"` | Nothing may be written, and nothing waits for an approval nobody can give. Matches the Claude runner's rooms without a repository, which have no file or command tools at all. | `exec --help` |
| `include_environment_context=false`, `include_permissions_instructions=false` | Codex would otherwise tell the model the folder it runs in (with the person's account name), the shell, the date and the time zone. | `core/src/config/mod.rs`; seen in a request to the stand-in |
| `skills.*`, `agents.enabled=false` | The skills installed on the computer, and the ones Codex ships with, are not offered. | `skills/src/` |
| `web_search` | `live` when the room allows the web, else `disabled`. Codex's search runs on OpenAI's side, not on the computer. | `protocol/src/config_types.rs`, `WebSearchMode` |
| `developer_instructions` | The same room instructions the Claude runner gives, plus a line saying there are no files and no command line. Double quotes become single quotes and backslashes slashes, so that the value survives every shell. | `core/src/config/mod.rs` |
| `--disable` | See below. An unknown feature name is an error, so only the names `codex features list` prints are passed. | `features/src/` |
| `--model`, `model_reasoning_effort` | The room's model and effort. | `protocol/src/openai_models.rs` |

Features switched off for every turn: `shell_tool`, `unified_exec`, `shell_snapshot`, `view_image`, `apps`,
`plugins`, `remote_plugin`, `hooks`, `memories`, `computer_use`, `browser_use`, `browser_use_external`,
`in_app_browser`, `image_generation`, `tool_suggest`, `goals`, `workspace_dependencies`,
`skill_mcp_dependency_install`, `multi_agent`, `multi_agent_v2`. A Codex that does not know `shell_tool`,
`--json`, `--ignore-user-config`, `--skip-git-repo-check` or `--sandbox` is refused, with a sentence saying
to update it.

What is left is Codex's answer, web search when allowed, and its JavaScript tool runner (`exec`, "no Node, no
file system, no network"), which it uses to call other tools. Codex 0.174.0 still offers its patch tool there.
The read-only sandbox refuses the write, and as a second guard the runner ends the turn, and shares nothing
from it, if Codex ever reports a command it ran or a file change that went through.

Codex's index of its sessions (an SQLite file) is given a throwaway folder for each turn
(`CODEX_SQLITE_HOME=<data>/rooms/<id>/codex-state/<random>`), so that a turn reads the room's conversation
from the rollout file and from nothing an earlier turn on that computer left behind.

### Events, and what the room shows

`exec/src/exec_events.rs` defines the events. The runner reads them a line at a time:

| Codex prints | The room shows |
|---|---|
| `thread.started` (`thread_id`) | Nothing. The id becomes the room's session id. |
| `item.completed`, `agent_message` | Its text, as a paragraph of the reply. Codex 0.174.0 does not stream text within a message in `exec --json`; each message arrives whole. |
| `item.started` / `item.completed`, `web_search` | A step: "Searching the web for ...", or "Reading <site>" for `open_page` and "Looking through <site>" for `find_in_page`. Searches and pages read are counted for the reply's footer. |
| `item.started` / `item.completed`, `mcp_tool_call` | A step, "Using <tool> from <server>", failed or not. |
| `item.*`, `command_execution` | Never allowed: the turn is stopped and nothing is shared. |
| `item.completed`, `file_change` with status `completed` | The same. A file change Codex reports as failed is shown as a failed step. |
| `reasoning`, `todo_list`, `collab_tool_call`, `error` items | Nothing. |
| `turn.completed` (`usage`) | The turn is over. |
| `turn.failed`, `error` | The reply fails with Codex's own words, with anything that looks like part of a key taken out. 401s become a sentence about signing in; quota and rate limits about the account's limit. |

## Moving the conversation between computers

Seen with Codex 0.174.0 against the stand-in: a turn run in one folder and one `CODEX_HOME` was carried on
from a copy of its rollout in another folder and another `CODEX_HOME`, with an empty session index, and the
second turn read the first. `src/client/runners/codexRollout.ts` does the moving.

- Codex keeps each conversation (a thread) as one JSONL file, its rollout, at
  `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, from the time the thread began, in UTC
  (`rollout/src/rollout_file_name.rs`).
- `codex exec resume <id>` looks for the id in its SQLite index first and, when that has no row, through the
  file names, then adds the row (`rollout/src/list.rs`, `find_thread_path_by_id_str_in_subdir`). So the file
  is the record and the index can be rebuilt from it. An id it cannot find fails with "no rollout found for
  thread id".
- After a turn, the runner finds the rollout, makes it portable, and the room stores it as it stores a Claude
  Code session file. Before the next turn, on whichever computer, the runner turns it back into a local file,
  puts it where Codex looks, and resumes it.

What in a rollout belongs to one computer or one person, and what is done about it before it leaves:

| In the rollout | Done |
|---|---|
| The room's working folder, which holds the person's account name, in the session header, each turn's settings and Codex's environment record | Swapped for the same placeholder the Claude runner uses, and back for the next computer's folder. Pictures are copied into that folder first, so their paths go the same way. |
| The folder Codex keeps its sign-in in (`CODEX_HOME`), in paths it records | Swapped for a placeholder of its own, and back. |
| The ChatGPT user and account that started the thread (`session_meta`, `creator_user_id` and `creator_account_id`) | Removed. A thread marked `account_scoped` belongs to an account only where each creator id is missing or the same (`thread-store/src/local_history_account.rs`), so without them the next person's Codex may carry on with it. |
| The plan's limits and credits, written after each reply (`event_msg` `token_count`, `rate_limits`) | Removed. |
| The sender's personal `AGENTS.md`, which Codex reads from `CODEX_HOME` and puts in the conversation as a message starting "# AGENTS.md instructions", and again in its `world_state` record (`core/src/context/world_state/agents_md.rs`) | The message's text is replaced by a line saying it was removed, and the record is emptied. Seen: with an `AGENTS.md` in the lab's `CODEX_HOME`, its text was in both places, and in neither after. |

Every other line is left byte for byte as Codex wrote it, including encrypted reasoning, which belongs to
the API. When a rollout cannot be resumed (another Codex version, a missing file), the turn falls back to the
Claude runner's way: a fresh thread, with the conversation replayed into it as text, and the reply says so.

## Usage and dollars

- `turn.completed` carries the thread's running totals, not the turn's. The rollout has a
  `token_usage_record` line after every request to the API, with its model, so the runner adds up those
  written since the rollout was restored, and prices each at its own model's rates. A Codex that writes no
  such lines is read from the difference between the last `token_count` totals before and after.
- Codex reports no dollars. On an API key, the runner works them out from OpenAI's Standard prices,
  <https://developers.openai.com/api/docs/pricing> (its Markdown copy at `.../pricing.md`), fetched on
  6 December 2026; the copy was dated 5 December 2026. A request of more than 272,000 input tokens is priced
  whole at the long-context rates, as the page says. Cache writes are at the 30-minute rate. Web search has a
  price of its own, which is left out. The table is `OPENAI_PRICES` in `codexRollout.ts`.
- The reply's footer says "about $x by OpenAI's prices", the tab says "by OpenAI's prices" on each person's
  line, and a note under the tab says how the number was made. A host's limit is counted in these estimates.
- On a ChatGPT plan, a turn shows its tokens and "on a ChatGPT plan", and no dollars: it counts against the
  plan's limits.

## Models and effort

`OPENAI_MODELS` in `src/protocol.ts`, taken from the catalog that ships inside Codex,
`models-manager/models.json`: the models it lists for people to pick (`"visibility": "list"`), in its own
order (`"priority"`), with their display names and `supported_reasoning_levels`.

| Model | Shown as | Efforts | Codex's default effort |
|---|---|---|---|
| gpt-6.2-sol | GPT-6.2-Sol | low, medium, high, xhigh, max | low |
| gpt-6.2-astra | GPT-6.2-Astra | low, medium, high, xhigh, max | low |
| gpt-6.1-terra | GPT-6.1 Terra | low, medium, high, xhigh, max | low |
| gpt-6.1-sol | GPT-6.1-Sol | low, medium, high, xhigh, max | low |
| gpt-6-astra | GPT-6-Astra | low, medium, high, xhigh, max | low |
| gpt-6-sol | GPT-6-Sol | low, medium, high, xhigh, max | medium |
| gpt-6-luna | GPT-6-Luna | low, medium, high, xhigh, max | medium |
| gpt-5.6-sol | GPT-5.6-Sol | low, medium, high, xhigh, max | low |
| gpt-5.6-terra | GPT-5.6-Terra | low, medium, high, xhigh, max | medium |
| gpt-5.6-luna | GPT-5.6-Luna | low, medium, high, xhigh, max | medium |
| gpt-5.5 | GPT-5.5 | low, medium, high, xhigh | medium |

- A new room on OpenAI starts on Codex's own default, GPT-6.2-Sol at low effort.
- Codex's `ultra` level is left out: it is `max` plus Codex starting helpers of its own without being asked
  (`core/src/session/multi_agents.rs`), and helpers are not built for these rooms.
- When someone picks a model that does not take the room's effort, the room gets the highest effort the model
  takes that is no higher, else its lowest. That is the rule Codex applies itself
  (`core/src/session/model_catalog_settings.rs`).
- This is the catalog bundled with Codex 0.174.0. Codex can also fetch a newer catalog for a ChatGPT
  account. The list has to be updated by hand when OpenAI changes it.

## Pictures, files and mentions

- Pictures go to Codex with `--image=<file>`, one per picture, and the model sees them as `[Image #N]`. They
  are copied into the room's folder first, because Codex writes their path into the rollout. Seen.
- Codex is not given PDFs: there is no way to attach one in `exec`. The page says to attach the pages as
  pictures or the text as a text file. Text files go in the message, as for Claude.
- `$name` in a message asks Codex to load the skill or app of that name (`skills/src/mentions.rs`), and
  `@name` a plugin (`core/src/plugins/mentions.rs`, `utils/plugins/src/mention_syntax.rs`). On a host, that
  would be the host's. Each `$` or `@` that starts a name gets a zero-width space after it, so the words read
  the same and name nothing. Skills, apps and plugins are switched off as well.
- `@path` reading a file from disk belongs to Codex's interactive screen (`tui/`), not to `exec`, which takes
  the words as written.

## Room tools over MCP

Not wired, because rooms on OpenAI have no shared repository yet, and that is where the Claude runner uses its
tool server. What was found, for when they do:

- A stdio MCP server can be given on the command line, and it is started even with `--ignore-user-config`:
  `-c mcp_servers.room.command="node" -c 'mcp_servers.room.args=["<server.mjs>"]'`. Seen.
- Codex 0.174.0 offers MCP tools as a "deferred tool namespace" (`mcp__room`) that the model reaches through
  its JavaScript tool runner. Seen in the request.
- With `approval_policy="never"`, a call fails with "MCP tool call requires approval, but approval policy is
  never" (`core/src/mcp_tool_call.rs`). Adding `-c mcp_servers.room.default_tools_approval_mode="approve"`
  (`config/src/mcp_types.rs`, `AppToolApproval`) lets it through. Seen: the call came back as an
  `mcp_tool_call` item with its result.

## Steering

`codex exec` reads its input once, before it starts, and nothing it reads during a turn reaches the model.
Codex's app server has `turn/steer` (`app-server-protocol/src/protocol/v2/turn.rs`, `TurnSteerParams`), and
`exec` itself runs on an app server inside it, but `exec` offers no way in. So in a room on OpenAI there is no
"Send as steer", the line above the message box says "Codex cannot take words added to a turn that is
running, so in this room you send them as a message once it is done.", and the relay refuses a steer for such
a room with the same sentence. Steering could be built later by running `codex app-server` instead of `exec`.

## Stopping

Stop ends the process tree, as for Claude Code: SIGTERM to Codex on macOS and Linux, `taskkill /T /F` on
Windows, where `codex` from npm is a `.cmd` wrapper around the real program. `exec` itself interrupts its turn
on Ctrl-C (`exec/src/lib.rs`), but a tree kill works the same on every system. Seen on Linux, against the
stand-in: SIGTERM in the middle of a slow request ends Codex with no `turn.completed`. A stopped turn shares
nothing, so the room's session stays as it was, and the next turn starts from it.

## Signing in, and paying

- `codex login status` prints on its error output: "Logged in using ChatGPT", "API key configured - " followed
  by the start and end of the key, a line for a personal access token or agent identity, or "Not logged in"
  (`cli/src/login.rs`, `run_login_status`). The app reads each line for the words that say which kind it is,
  and drops the line. Nothing after "API key configured" is kept.
- What pays: an API key; or a ChatGPT plan, which includes a personal access token, since that belongs to a
  ChatGPT account (`protocol/src/auth.rs`, `has_chatgpt_account`).
- `codex exec` lets a key in `CODEX_API_KEY` pay before any sign-in in its folder, and `login status` does not
  look at it (`login/src/auth/manager.rs`, `load_auth`). So for a turn run as a room's host the variable is
  left out of Codex's environment, and the turn is paid by the sign-in Settings shows. Its value is never read.
- Each person's own turns run on their usual Codex sign-in, in their usual `CODEX_HOME`.
- A host's turns run with `CODEX_HOME=<data>/host-codex`. That folder must be signed in with an API key. A plan
  there refuses to host, as a Claude plan does: a plan is for its own subscriber.
- Codex takes a key only on its input, `codex login --with-api-key` (`cli/src/login.rs`). Its browser sign-in
  always makes a ChatGPT sign-in, whatever else it fetches (`login/src/server.rs`, `persist_tokens_async`).
  So there is no sign-in the page could start without handling a key, and no "Sign in for hosting" button
  for Codex. Settings shows the command instead, with this computer's folder in it, and a **Check again**
  button that asks `codex login status` in that folder:

  ```
  printenv OPENAI_API_KEY | CODEX_HOME='<data>/host-codex' codex login --with-api-key
  ```

  On Windows, in PowerShell:

  ```
  $k = $env:CODEX_HOME; $env:CODEX_HOME = '<data>\host-codex'; $env:OPENAI_API_KEY | codex login --with-api-key; $env:CODEX_HOME = $k
  ```

- **Sign out of hosting** runs `codex logout` with that folder.

## Taking part from a browser

A seat in a browser (`docs/host-mode.md`, "A seat in the browser") works in a room on OpenAI as in a Claude room:
it never runs a turn, so its messages run on the room's host, here on Codex signed in for hosting with an API key,
and wait in line while the room has none. What differs is what the room allows: the page offers only OpenAI's models
and efforts, has no "Send as steer" (the seat gives one back with `OPENAI_NO_STEER` and the relay refuses it), and turns
a PDF away in the app's own words (`notAttachedSaid` in `src/fileKind.ts`, which both use). Making a room from a
browser offers the same choice of provider as the app, through the same `settingsAsked`. Someone with the app who
sends a browser's waiting message from their own computer runs it on their own Codex, and the app checks Codex, not
Claude Code, before it takes it. The invitation asks the relay whether the room runs on OpenAI (`peeked.provider`) and
names Codex for the app.

## In the protocol (17, and 18)

`PROTOCOL_VERSION` is 18. Protocol 18 changed nothing for rooms on OpenAI: it brought repositories through the Co-op
Mode GitHub App, and `docs/cloud.md`, "In the protocol (18)", under "Repositories through the Co-op Mode GitHub App",
lists all of what it changed. A room on OpenAI still has no repository, so it is refused one through the app too, and
the relay gives it neither a page to connect one nor a pass.

Rooms on OpenAI came in protocol 17, together with taking part from a browser (`docs/host-mode.md`, "A seat in the
browser") and rooms hosted in the cloud (`docs/cloud.md`). This is the one place that lists what 17 changed, all three
sets:

- For rooms on OpenAI: `RoomSettings.provider`, `'openai'` or left out for Claude, set when the room is made and
  refused in any later `settings.change` that names another; in such a room the model and effort have to be one of
  `OPENAI_MODELS` at an effort it takes, and there is no `workspace` and no `agents`, while a Claude room refuses
  OpenAI's models; `TurnUsage.estimated` for dollars worked out from OpenAI's prices and `TurnUsage.plan` for a turn
  on a ChatGPT plan; the relay refuses `turn.steer` in a room on OpenAI with `OPENAI_NO_STEER`.
- For taking part from a browser: `hello.browser` marks a seat that never runs a turn or hosts; `Member.browser`
  shows it to the room; `RoomSnapshot.visuals` gives such a seat the key it asks for visuals with; `peek` and
  `peeked` let the invitation page ask whether a room has a host; `queue.take` and the `taken` event are someone with
  the app sending a browser's waiting message.
- Where the two meet: `peeked.provider`, `'openai'` for a room on OpenAI and left out for Claude, so that the
  invitation page can say what each way in needs. It is told only to someone with the room's code, who could join and
  read the room's settings anyway.
- For rooms hosted in the cloud (`docs/cloud.md`, "What changed in the relay and the app", has each in full):
  `hello.room.create.cloud`, refused with `no_cloud` on a relay with no password for making rooms or no cloud service
  connected, with `bad_settings` and `OPENAI_NO_CLOUD` for a room on OpenAI, and with `bad_settings` and
  `CLOUD_NO_REPOSITORY` for a room with a `workspace`, as is any later `settings.change` that would give a cloud room
  one, whoever sends it, its own machine included (from 18, one through the GitHub App is let through, and any other is
  refused with `CLOUD_APP_ONLY` where the cloud service has the app); `HostState.cloud` and `cloud` on the `host` event for a room whose
  host is its machine in the cloud; the cloud service's own messages on `/ws` (`cloud.hello`, `cloud.welcome`,
  `cloud.room`, `cloud.gone`, `cloud.ack`, `cloud.sleep`, `cloud.wake`, `cloud.fail`, and `CloudRoom`); a cloud room's
  host granted nothing while it sleeps; `cloud` in a saved room; and `cloud` in the answer to `/app/version`.
- Where the cloud meets the browser: `peeked.cloud`, there when the room's host is its machine in the cloud, so that
  the invitation can say that nothing is needed in a browser and that the machine may be asleep and wakes on a
  message. It is told only to someone with the room's code, who could join and see the room's host anyway. A seat in a
  browser reads `cloud` from `/app/version`, as the app does, to offer the cloud on its start page.

## Not built, and why

- **Shared repositories.** A Codex turn in a container, with the room's tools over MCP, a commit per turn,
  the preview and the terminal, is as large as the Claude side was. Rooms on OpenAI refuse a repository with
  "A room that runs on OpenAI cannot work in a shared repository yet. Make a Claude room for that, or carry on
  without one." The MCP findings above are the start of it.
- **Subagents and workflows.** Codex's helpers work differently from Claude Code's, and were switched off.
- **Steering.** See above.
- **PDFs.** See above.
- **Hosting in the cloud.** A room's machine in the cloud (`docs/cloud.md`) runs Claude Code only: Codex there
  would need the cloud service's proxy to speak OpenAI's Responses API and a provider of its own in the machine's
  Codex settings (`docs/cloud.md`, "Codex, later"), and a way to run as the room's own user. Until then the relay
  refuses `cloud: true` for a room on OpenAI with `OPENAI_NO_CLOUD`, "A room on OpenAI cannot be hosted in the cloud
  yet: the cloud runs Claude rooms only, for now.", the start pages turn the cloud off when OpenAI is picked and say
  that sentence, and the app on a room's machine does not run Codex at all.

## Not tried

- Windows. The `.cmd` wrapper, quoting of `developer_instructions` through it, the tree kill and the
  PowerShell sign-in command were read, not run.
- A real OpenAI account, on a plan or a key. How a plan is reported was read from Codex's source; usage
  records were seen only from the stand-in.
