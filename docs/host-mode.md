# Host mode: one computer runs every turn

A design, of which the core (step 1 under "The order to build it in") is built on the branch `host`, and the seat
in the browser (step 3) on the branch `web-seat`. The rest is not. 5 December 2026, and 6 December for step 3.

A host in the cloud for every room, with waking and sleeping, paid by whoever runs the relay, is designed and built
apart from this: see `docs/cloud.md`.

What was built differs from the first draft of this design in these ways:

- The room's host is told to everyone as `RoomSnapshot.host`, with the host's limit in it and whether the
  host is away, and changes arrive as a `host` message. There is no `Member.host`.
- The limit is for any 24 hours, not for a calendar day, so that it means the same in every time zone.
  It travels with `host.set`, so the room can show it.
- A host says it is hosting each time it connects. Until it does, the relay sends it nothing to run, in
  case what came back under the host's name is the ordinary app.
- A computer can also host from its own page, with a button in Settings, when it is signed in with a key.
- The turns a computer runs as a room's host use a folder of Claude Code's own, `host-claude` in the app's
  data folder, which Settings signs in with a key from the Console. Its owner's usual sign-in stays as it is,
  and still runs their own turns. `--claude-config <dir>` names one folder for everything instead.
- The service file (`co-op-mode host --install`) moved to step 2, with the notes for Boat.

## In short

Today each turn runs on the computer of the person who sent it, under that person's Claude sign-in. Host
mode is a second way for a room to work: one computer, the **host**, runs every turn, whoever asked. The
host is signed in with an API key, never with a plan. The others only send and watch.

| | Each on their own (today) | Hosted |
|---|---|---|
| A turn runs on | the sender's computer | the host |
| It is paid by | the sender's plan | an API key on the host |
| To send, a person needs | the app, Claude Code, and Docker for a room with a repository | the app, or only a browser |
| The room's files are | on every sender's computer, kept the same through git | on the host only |
| The preview is | on one person's computer | on the host, at one address for everyone |
| When the sender closes their laptop | the turn dies | the turn carries on |

Host mode does not replace the first way. A room starts as it does today, and becomes hosted when
someone starts a host for it. It can go back at any time.

## What it is for

- **Sending from a phone, or from a browser with nothing installed.** The sender no longer runs anything.
- **Nobody's computer has to stay on.** A long turn finishes while everyone is away.
- **One copy of the project.** No Docker on each person's computer, no waiting for each computer to
  fetch the room's branch, and one preview that everyone opens.
- **Cheaper re-reading.** What Claude has just read is kept for a few minutes and costs far less to read
  again, but only for the same account. On one key that holds across people. Today every change of
  sender is a different account reading the whole conversation again from cold.

## Who pays, and the rules this follows

This is the part the design starts from, because the app exists to keep each person's plan to that person.

**What Anthropic's page for Claude Code says** (link under Sources; this is a reading of it, not legal advice):

- A plan sign-in is for the subscriber's own ordinary use. Limits assume one individual.
- A product may not send its users' requests through plan sign-ins, and may not collect or pass on
  Claude sign-ins.
- A product that runs Claude Code may not pay for its users' Claude usage. Each user brings their own
  key or plan.
- None of that stops people from setting up their own API key in their own development environment for
  their own authorized users, as long as the usage is billed to the key's owner and is not resold.

**What follows for host mode:**

1. **The host runs on an API key, and refuses otherwise.** Claude Code says how it is signed in:
   `claude auth status` prints `authMethod`, which is `api_key` for a key and `claude.ai` for a plan.
   The app already runs that command to check that Claude Code is signed in. A host whose answer is
   not `api_key` does not offer to host, and says why. A plan on the host would mean other people
   steering one person's subscription, which is the thing this app was made to avoid.
2. **The key belongs to the people in the room, never to the app.** Whoever starts the host signs it in.
   Nothing about the app or the relay brings a key with it.
3. **The app still never reads, stores or sends a key.** The host is signed in through Claude Code's own
   command, `claude auth login --console`, which keeps the sign-in where Claude Code keeps its own: in the
   folder kept for hosting. Settings starts that command and never writes to it. The app starts the
   unmodified `claude` program as it does today.
4. **The room always says who is paying.** The message box, the running reply and the tab all say so.

**The API credit that comes with Max** (both of you have it):

- $100 a month for each Max plan, claimed by linking the plan to a Claude Console organization.
- It pays for `claude -p` when that runs on an API key from the linked organization. That is what the
  host does. It does not pay for Claude Code run from the desktop app, an IDE or a GitHub Action.
- One plan links to one organization, and one organization takes credit from one plan. So your two
  credits cannot be put into one balance. Either one of you hosts, or the host holds a sign-in for each
  of you (see "Seats", phase 4).
- When the credit is used up, requests stop until next month, unless the organization has bought
  credit or has auto-reload on. Nothing is charged to the plan. Left that way, the credit is its own
  spending limit.

## How a turn goes

Two roles that are one today come apart: the **asker**, who wrote the message, and the **runner**, whose
computer runs it. In a room without a host they are the same member, and nothing changes.

```
asker's app or browser            relay                          host
        |  turn.request  ------------>|                              |
        |                             |  queue, first come first served
        |                             |  turn.granted (for: asker) ->|
        |  <----------  turn.taken    |                              |  fetch the files attached,
        |                             |                              |  start Claude Code
        |  <----  turn.delta, turn.progress, as today  <-------------|
        |                             |  <-----------  turn.commit   |
        |  <----  the reply, as an event to everyone                 |
```

### What changes in the protocol (it becomes 12)

- **The room has a host, or has none.** `RoomSnapshot.hostId` names a member, or is null. A member's app
  offers with `{ type: 'host.set', on: true }` and withdraws with `on: false`. Anyone in the room can
  send `on: false` for the current host, which is how a room goes back to each on their own. Each
  change is an event in the log: "Boat is now the room's host. Turns run there, on its API key."
- **One host at a time.** A second offer is refused, and the refusal names the host there is.
- **`ActiveTurn.runnerId`** names the host for a hosted turn. Everything the relay accepts only from the
  turn's holder (`turn.delta`, `turn.progress`, `turn.heartbeat`, `turn.commit`, `turn.fail`) it then
  accepts from the runner. `ActiveTurn.memberId` stays the asker, so the page keeps saying whose
  question Claude is answering.
- **`turn.granted` gains `for`,** the asker's member id, and goes to the host. The asker's app gets
  `turn.taken` instead, so it stops waiting for a turn of its own.
- **`turn.request` gains `merge`.** Today "Have Claude merge it" is known only to the sender's own app.
  The host has to be told.
- **The reply event gains `host`,** the member that ran it. A reply without it ran on its asker's account.
- **`Member.host`** marks the member that is hosting, for the people list.

### What stays as it is

The queue and its order, the prompt event, attached files (`file.put` by the asker, `file.get` by the
host), the steps and helpers of a running turn, tasks, visuals, the watch link, compacting, the
30-minute limit on a turn, and the session file going to the relay after every turn. That last one is
what lets a room leave host mode, or move to a new host, and carry on from where it was: it is the same
handing-over that happens today between two people's computers.

### The cases that are new

- **The host is away.** Requests wait in the queue instead of being granted, and the room says "The host
  is away. Messages will run when it is back." Anyone with the app can turn host mode off and send on
  their own account.
- **The asker leaves.** Today a queued request is dropped when its sender disconnects, because nobody
  else could run it. In a hosted room it stays and runs. That is the point of the mode.
- **The host disappears in the middle of a turn.** The same as today: after 30 seconds without a
  heartbeat the relay ends the turn and says so.
- **Stopping.** The asker can stop their turn at any time and anyone else after two minutes, as today.
  The relay passes the stop to the host.
- **Bringing in your own commits, catching up with main.** These run on the host, in its copy.

## The host app

A new command, `co-op-mode host`, which is the app without a page of its own to look at:

```
co-op-mode host --relay wss://… --room k7m2-x9qd --name Boat --limit 10
```

- It joins the room as a member, checks the sign-in (rule 1 above), and offers to host.
- **It reuses the turn code there is.** `executeTurn` in `src/client/session.ts` takes its text, files
  and speaker from the app's own pending message. It will take them from an "ask" instead: the asker's
  name, and the text, files and pointing from the prompt event. For a person's own turn the ask is
  their own, so there is one path, not two.
- **`--limit <dollars>`** is the most the host spends in a room in a day, by Claude Code's own cost
  figure for each reply. Past it, a turn is refused with a reason everyone sees. The limit belongs to
  the person whose key it is, so it is set where the key is and nowhere else.
- **It updates itself.** When the relay moves to a newer protocol, a host with nobody at it would be
  stranded. It fetches the newer build from its relay, as `co-op-mode update` does, and starts again.
- **It starts with the computer.** On Linux, a systemd service file, written by
  `co-op-mode host --install`.
- The same command works on a person's own PC. That is how this gets tested first.

## What the others see

- **The message box** says "To Claude, on the room's host (Boat). Paid by the host's API key." where it
  says "Sending runs a turn on your account" today.
- **The reply** says "Claude, on the host, for Hunter".
- **The tab** shows dollars for hosted turns, by who asked, and what is left of the host's limit for the
  day. A person who wants to settle up has the numbers.
- **The people list** marks the host. A host that is away is shown as away, not hidden.
- **Settings** gains one line: "Turns run on: the host (Boat)", with a button to go back to each on
  their own, or, when there is no host, the command that starts one.

## The room's files and the preview

- **One copy.** The container with the repository runs on the host. Nobody else needs Docker.
- **Still committed and pushed after each turn,** to the room's branch, as today. Anyone can still pull
  it, and leaving host mode works because every computer can fetch it.
- **The preview** already goes through a door (`src/client/previewFront.ts`) that asks callers from
  other computers for a key and then sets a cookie. That was built for the same network. A host gets
  one new option, `--preview-url`, the address the door is reachable at from outside. The page then
  offers the preview at that address to everyone.
- **Pointing** at something in the preview keeps working. The door's script already answers only to
  addresses the app names, and the new address joins that list.

## A seat in the browser (how a phone gets to type)

Built, as step 3. At `<relay>/room#<code>` a person gives a name and joins as a member. The page speaks to the
relay directly and keeps its member key in the browser's own storage. The README says what it can do, under
"From a browser, with nothing installed", and SECURITY.md what it keeps.

What was built differs from this section's first draft:

- It is not the watch page grown a seat, but the room's own page (`src/ui/app.ts`), served by the relay with a
  seat that runs in the page (`src/web/seat.ts`) in place of the app on a computer. The page talks to either
  through the same `ui.*` commands and `local.*` messages (`src/ui/link.ts`), so nothing of the room's page is
  written twice, and it does everything a member does except what needs a computer of one's own.
- In a room without a host the box for Claude is not taken away. Messages from a browser wait in line, and say so,
  until a host joins, or until someone with the app takes one to send from their own computer as their own, on
  their own account. Messages from people with the app run past them.
- Protocol 17: `hello.browser` marks a seat that never runs a turn or hosts; `Member.browser` shows it to the room;
  `RoomSnapshot.visuals` gives such a seat the key it asks for visuals with; `peek` and `peeked` let the invitation
  page ask whether a room has a host, `peeked.provider` whether it runs on OpenAI, and `peeked.cloud` whether its host is its machine in the cloud; `queue.take` and the `taken` event are someone with the app sending a
  browser's waiting message. Protocol 17 also brought rooms on OpenAI and rooms hosted in the cloud: `docs/openai.md`,
  under "In the protocol", lists all three sets.

## Where the host lives

| | Costs | Good for |
|---|---|---|
| One of your own computers | nothing | trying it; a session where one of you is at the desk anyway |
| A Boat sandbox | about $20 a month | a room that is there whenever anyone wants it |
| Any Linux machine with Node, Docker and Claude Code | varies | the same |

**What was checked about Boat** (their pages, not tried):

- An Ubuntu VM with Docker and Node already on it. Claude Code runs in it.
- $0.036 an hour for the usual size, so about $26 for a month without stopping. The lowest plan is $20.
- It stops by itself after a set time, counted from when it started or resumed, not from when it was
  last used. `boat extend` moves the time. It can be set never to stop.
- Stopped, it costs nothing and keeps its disk. Resuming takes a few seconds. Programs do not come
  back, but systemd services that are enabled start again, which is why the host is a service.
- `boat host <id> <port>` gives a port an `https://…on.boat.dev` address that stays the same across a
  stop and a resume. Without `--public` the address carries a token. That is the `--preview-url`.
- A stopped sandbox is resumed with the `boat` command or their web API. Nothing says that a request to
  its address wakes it.

**Keeping it awake, and waking it:**

- The host takes `--after-turn "<command>"`, run after each turn. On Boat that is `boat extend --hours 2`,
  so the sandbox stays up for two hours after the last turn and then stops by itself.
- A person's app takes `--wake "<command>"`, run on that person's computer when they send to a host
  that is away. On Boat that is `boat resume <id>`, under their own Boat sign-in.
- The relay is not given a Boat key. It holds no secrets today and should stay that way. So a phone
  cannot wake a sleeping host. Someone with the app can, or the host is left running.
- To begin with: leave it running during the hours you work, and do not build waking until it is missed.

## Money

Opus 5.5 at API prices, per million tokens: $4 to read, $20 to write, $5 to put into the short-term
cache, $0.20 to read from it.

A rough turn in a conversation that has reached 100,000 tokens, with five tool calls:

- **Warm** (someone sent within the last few minutes on the same key): six reads from cache, a little
  new text cached, a few thousand tokens written. About **$0.20**.
- **Cold:** the first read puts the whole conversation into the cache, $0.50, then as above. About **$0.70**.

So $100 is somewhere between 140 and 500 such turns a month, more after compacting. These are
estimates from list prices and a guess at a typical turn. The tab will show the real figures.

## What could go wrong

- **The room code is now a way to spend from someone's key.** Three things bound it: the credit stops
  when it is used up, the host's `--limit` per day, and a spend limit on the key's workspace in the
  Console. A fourth would be asking a member of the room to let each newcomer in (decision 3).
- **Whoever can get into the host's computer can use its key.** On a VM, that is whoever has its SSH
  access. Use a key made for this, in a Console workspace of its own.
- **A member could offer to host with a changed app** and answer as if it were Claude. The same is true
  of any member's own turns today. Who the host is, and each change of host, is in the log.
- **Everything attached in the room is fetched by the host.** It is already readable by every member.
- **The host's container runs commands for everyone,** inside the same limits as a container on a
  person's own computer today.

## The order to build it in

1. **The core. Built.** Protocol 12, the relay's two roles, `co-op-mode host` with the sign-in check,
   the limit and self-update, the page's wording, dollars in the tab. Tested with the simulated runner
   and a stand-in for Claude Code. Still to do: run it on one of your own computers with a real key.
2. **The preview from outside**, `--preview-url` and `--after-turn`, the service file, and a page of
   setup notes for Boat.
3. **The seat in the browser. Built.** Tried with a host on a stand-in for Claude Code, in Chrome at a
   computer's width and a phone's.
4. **Seats: each person's own key on the host.** The host keeps one Claude Code sign-in per person, each
   in a folder of its own (`CLAUDE_CONFIG_DIR`, which gives a separate sign-in and session folder), and
   runs each turn under its asker's. Each person signs in themselves, on the host, with Claude Code's
   own command. That keeps the app's first rule in host mode too: whoever asks, pays. It also uses both
   of your credits. The cost is that each key has its own cache, so a change of asker reads cold more often.
5. **Waking**, if it turns out to be missed.

## Not known yet

- How `claude auth status` reports a Console sign-in was read from the program's text (`api_key`, with
  the source "/login managed key"), and seen for a key in the environment. It was not run with a real
  Console sign-in.
- Whether the API credit is applied to `claude -p` on a VM exactly as the help article says.
- Whether Boat's addresses carry WebSockets, which a dev server's live reload needs.
- Whether the `boat` command works inside a sandbox on itself. Their page suggests it does.
- Whether friends working on a project together are "the customer's own authorized users" in
  Anthropic's sense. It reads that way for a few people sharing a key one of them owns. For anything
  bigger, their page says to ask their sales team.

## Decisions

1. **What comes after the core:** the preview from outside, or the seat in the browser?
2. **One key, or seats from the start?** One key is simpler and reads warm. Seats keep "whoever asks,
   pays" and use both credits.
3. **Getting into a hosted room:** the room code and the limits, or a member lets each newcomer in?
4. **Where the first host runs:** one of your computers, or a Boat sandbox from the start?

## Sources

Checked on 5 December 2026.

- Claude Code, Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance
- Monthly API credits for Max, Ultra, and Team plans: https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans
- Use the Claude Agent SDK with your Claude plan: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- Claude API pricing: https://platform.claude.com/docs/en/about-claude/pricing
- Boat: https://boat.dev/ and https://docs.boat.dev/faq
- Claude Code 2.1.337, `claude auth status`, `claude auth login --help`, run without a sign-in and with a made-up key.
