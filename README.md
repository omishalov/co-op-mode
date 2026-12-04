# Multiplayer

Several people share one Claude Code conversation. Each message runs on its sender's own computer, with the Claude Code that person installed and signed in to, so each person pays for what they send.

Claude can search the web and read pages when the room allows it. It has no access to anyone's files or computer; workspace sync comes later.

## Try it

You need [Node.js](https://nodejs.org) 18 or newer and a recent Claude Code that you have signed in to (`claude` in a terminal).

```
node dist/multiplayer.cjs doctor     check that Claude Code is ready on this computer
node dist/multiplayer.cjs            start, and open the chat in your browser
```

`dist/multiplayer.cjs` is one self-contained file. Build it with `npm install && npm run build`, or copy it from someone who has.

To look around without spending anything, add `--runner sim`. Replies are canned and no model is called. A message that mentions "markdown" gets a formatted sample back.

## Bringing in a second person

Everyone in a room must reach the same relay. Started with no options, the app runs a relay that only this computer can reach, which is enough to try things out in two browser windows.

| Where the other person is | What to run |
| --- | --- |
| On your network | You: `node dist/multiplayer.cjs --lan`. It prints the address to give them. They: `node dist/multiplayer.cjs --relay <that address>` |
| Anywhere else | Host the relay somewhere public (below). Both: `node dist/multiplayer.cjs --relay wss://your-relay.example.com` |

One person starts a room and passes on the code. The other enters it under "Someone gave you a code".

Whoever starts the room picks its model, its effort level and whether Claude may use the web: Opus 5.5 at medium effort with web access unless they change it. Every message in that room runs with those choices, whoever sends it, so nobody's turns quietly use something cheaper or dearer than the rest. The choices are shown at the top of the room and cannot be changed afterwards.

`--lan` also lets you open your own chat page from another device on your network, such as a laptop while the app runs on a desktop. It prints a link for each network address. That link carries the page's secret, and anyone who has it can send messages that run on your Claude Code, so keep it to yourself. The page is plain HTTP, so only use this on a network you trust.

### Hosting the relay

The relay is the same file: `node dist/multiplayer.cjs relay`. It listens on `$PORT` when that is set, which is how hosts such as Render pass the port. Build command `npm install && npm run build`, start command `node dist/multiplayer.cjs relay`. Rooms are saved to `./relay-data`; on a host without a persistent disk they are lost when the service restarts.

## How a turn works

1. You press Send. The relay puts you in line and grants the turn lock when it is free, so only one reply runs at a time.
2. Your client downloads the room's Claude Code session from the relay and restores it into your own Claude Code sessions folder.
3. Your client runs `claude -p --resume <session>` on your computer. The reply streams to everyone in the room.
4. Your client uploads the updated session and releases the lock. The next sender starts from it.

A turn that fails, is stopped, or loses its connection never uploads anything, so the room's session stays exactly as it was.

If a session cannot be resumed on someone's computer, their client replays the conversation as text into a fresh session and the room carries on from that one. The reply says when this happened.

## Web access

In a room with web access Claude gets two tools, web search and page reading, and nothing else. A search runs on Anthropic's side. A page read is made from the sender's own computer, so the website sees that person's internet address.

- While Claude searches or reads, everyone in the room sees what it is doing, and each reply says how many searches and pages it took.
- Research turns cost more than plain chat, and the sender pays. What Claude found also stays in the conversation, so every later message from anyone re-reads it.
- Claude Code refuses to read `localhost` and names without a dot. The app also refuses the private address ranges and common home and office network names, so one person's message cannot point Claude at a device on another person's network. This is a best-effort block on names and addresses, not a firewall.
- A web page can contain text written to manipulate Claude. Claude is told to treat pages as information only, but no instruction makes that certain. The most such a page could reach is this conversation, because Claude has no other tools here.

## Who pays, and what the relay can do

- The relay never calls a model and never sees a login, token or API key. It stores the room's messages and session file and passes them between members.
- Each client starts the unmodified `claude` program that its owner installed. Whatever that program is signed in with, subscription or API key, is what the turn is charged to. The app reads only whether Claude Code reports being signed in.
- A long conversation costs more to continue, and the cost lands on whoever sends next, because their account re-reads all of it. The tab beside the chat shows the conversation's size and each person's share.

Check Anthropic's current terms before you distribute this to other people. Their rules on third-party tools and subscription logins have changed several times.

## What the others in a room can see

- Your name, your messages, and Claude's replies to them.
- What Claude searched for and which pages it read during your turns, and what it took from them.
- In the shared session file: your operating system and version, and which model answered.

What stays on your computer:

- Your Claude login.
- Your personal Claude Code setup. Turns run in Claude Code's safe mode, which leaves out your `CLAUDE.md`, hooks, plugins, skills and MCP servers, so none of it enters the shared session.
- Your folder paths. The path of the room's working folder is replaced with a placeholder before the session is uploaded.

A room code is the only thing protecting a room, so share it the way you would share a password. Anyone with the code and the relay's address can read the whole conversation and add to it.

## Limits in this version

- No file access, no code execution and no connectors. Web search and page reading are the only tools.
- Everyone needs a Claude Code new enough to have `--tools` and `--safe-mode`. The app checks and says so.
- Everyone's account must be allowed to use the room's model. If someone's is not, their turns fail with Claude Code's own error and the room carries on.
- The model and effort lock is applied by each person's app. The relay cannot verify it, but every reply shows which model answered.
- Mixed Claude Code versions in one room should work, but the session file format belongs to Claude Code and can change between versions. The replay fallback covers the case where it does.
- The whole session file is uploaded after every turn. That is fine for chat and too slow for very long sessions.
- No accounts, no message editing, no room deletion.

## Layout

```
src/protocol.ts            messages between client and relay
src/roomState.ts           a client-side copy of a room, shared by the client and the UI
src/relay/room.ts          one room: members, event log, turn lock and queue, transcript
src/relay/server.ts        WebSocket transport and saving rooms to disk
src/client/session.ts      one seat in one room; runs this person's turns
src/client/app.ts          local web server that connects the browser UI to the session
src/client/runners/        the runner interface, the Claude Code runner, a simulated runner
src/ui/                    the browser UI
test/                      node --test suites, including a stand-in for the claude program
```

The rest of the client knows a runner only as "run one turn against the room's session and report text as it arrives". Workspace sync will add a runner that works inside a container, and `workspaceRev` is already reserved in the protocol for it.

## Development

```
npm install
npm test           unit and end-to-end tests; no Claude login needed
npm run typecheck
npm run build
```
