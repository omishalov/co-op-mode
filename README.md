<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/lockup-on-dark.svg" />
    <img src="brand/lockup-on-paper.svg" alt="Co-op Mode" height="64" />
  </picture>
</p>

# Co-op Mode

Several people share one Claude Code conversation. Each message runs on its sender's own computer, with the Claude Code that person installed and signed in to, so each person pays for what they send. A room can also run on OpenAI's models instead, with OpenAI's Codex in place of Claude Code: see [Rooms on OpenAI](#rooms-on-openai).

The project's website, with the steps to set it up: <https://omishalov.github.io/co-op-mode/>

This project is not made by, endorsed by, or affiliated with Anthropic or OpenAI. Claude and Claude Code are Anthropic's products. ChatGPT and Codex are OpenAI's.

![A room seen by Ada, its owner, with Sam in it: the conversation with Claude in the middle, with a chart Claude drew; the room chat on the left; the task list and the tab on the right. The replies are simulated.](docs/room.png)

## Who pays

A **relay** holds the rooms and passes messages between the people in them. An app on each person's computer runs that person's turns with their own Claude Code and their own sign-in. The relay never calls a model and never sees anyone's sign-in, and nobody's turns use anyone else's subscription. More in [Who pays, and what the relay can do](#who-pays-and-what-the-relay-can-do).

A room can instead have a host: one computer that runs every turn, whoever asked, paid for with an API key. See [A host](#a-host-one-computer-runs-every-turn). Then nobody else needs anything installed: they can take part [from a browser](#from-a-browser-with-nothing-installed), on a phone too. On a relay whose operator runs the cloud service, that host can be a machine of the room's own in the cloud, paid by the operator, so that nobody in the room installs anything at all, not even to make the room: see [Hosting rooms in the cloud](#hosting-rooms-in-the-cloud).

## What you need

- [Node.js](https://nodejs.org) 18 or newer.
- Claude Code, installed and signed in (`claude` in a terminal), new enough for the options the app uses. `node dist/co-op-mode.cjs doctor` checks.
- For a room on OpenAI instead: Codex, installed and signed in (`codex login` in a terminal). The doctor checks it too. See [Rooms on OpenAI](#rooms-on-openai).
- In a room with a host, only the host needs either of them.
- For a room that works in a shared repository only: Docker, running, and git signed in to the repository. See [Working in a shared repository](#working-in-a-shared-repository).
- Windows, macOS or Linux. The app runs in a terminal window and the room opens in your browser. The tests run on Linux and Windows.

## Try it in two minutes

This runs on one computer with simulated replies, so no model is called and nothing is spent. Clone this repository, and in its folder:

```
npm install
npm run build
node dist/co-op-mode.cjs --runner sim
```

That starts a relay only this computer can reach, and opens the app in your browser. Enter a name and start a room.

One app is one person. For a second person, start a second app in another terminal, with a folder of its own for its settings:

```
node dist/co-op-mode.cjs --runner sim --data ../second-person
```

It uses the relay the first one started and opens in another browser window. Enter another name, and the first room's code under "Someone gave you a code". Send messages from both windows. A message with the word "visual" in it gets a sample chart back. To use Claude for real, leave out `--runner sim`. More in [Try it](#try-it).

## Use it with friends

Everyone in a room must reach the same relay. Those who do not have the app get it from the relay, with an invitation link.

- On your own network: start with `--lan`. See [Bringing in a second person](#bringing-in-a-second-person).
- On Render: `render.yaml` is a blueprint for the relay. See [Hosting the relay](#hosting-the-relay) and [Keeping rooms](#keeping-rooms).
- In Docker: the `Dockerfile` builds the relay into an image. See [Hosting the relay](#hosting-the-relay).
- On a computer of your own that others can reach: `node dist/co-op-mode.cjs relay`, with [a password for making rooms](#a-password-for-making-rooms) and, behind a proxy, [the proxy setting](#wrong-guesses-and-proxies-in-front-of-the-relay).

## What is in it

- [A shared git repository](#working-in-a-shared-repository), worked on in a container on each sender's computer, one commit per turn.
- [Attached files](#attaching-files): pictures, PDFs and text.
- [Web access](#web-access) and [visuals](#visuals) that Claude draws in the conversation.
- [A room chat](#talking-to-each-other-the-room-chat) that does not call Claude, and [a task list](#the-task-list) shared with Claude.
- [A watch link](#letting-people-watch-the-watch-link) for reading along without the app.
- [Taking part from a browser](#from-a-browser-with-nothing-installed), with nothing installed, in a room with a host, on Claude or on OpenAI.
- [A preview](#looking-at-the-project-the-preview) of the project beside the conversation, and pointing at something in it to show Claude.
- [Subagents and workflows](#subagents-and-workflows), as a room setting.
- [Compacting](#compacting-the-conversation) a long conversation into a note.
- [A host](#a-host-one-computer-runs-every-turn) that runs every turn on an API key, or [a machine in the cloud](#hosting-rooms-in-the-cloud) for each room, paid by whoever runs the relay.
- [Rooms on OpenAI](#rooms-on-openai), with Codex in place of Claude Code.
- [Who can come in](#who-can-come-in-the-owner-removing-someone-changing-the-code): an owner, removing someone, changing the code.

Claude never has access to anyone's own files beyond what they attach.

## Status

Early. The relay and every app in a room must speak the same protocol version. An app asks its relay for newer builds and updates itself from it when you press **Update and restart** (see [Updates](#updates)). What is untested or limited is in [Limits in this version](#limits-in-this-version).

## Contents

[Try it](#try-it) · [Finding your way around](#finding-your-way-around) · [Bringing in a second person](#bringing-in-a-second-person) ·
[Who can come in](#who-can-come-in-the-owner-removing-someone-changing-the-code) · [Changing the room's settings](#changing-the-rooms-settings) · [How a turn works](#how-a-turn-works) ·
[The room chat](#talking-to-each-other-the-room-chat) · [The task list](#the-task-list) · [Compacting the conversation](#compacting-the-conversation) · [Web access](#web-access) ·
[Subagents and workflows](#subagents-and-workflows) · [A host](#a-host-one-computer-runs-every-turn) · [From a browser](#from-a-browser-with-nothing-installed) · [Rooms on OpenAI](#rooms-on-openai) · [Hosting rooms in the cloud](#hosting-rooms-in-the-cloud) · [Visuals](#visuals) · [Attaching files](#attaching-files) ·
[Working in a shared repository](#working-in-a-shared-repository) · [Who pays, and what the relay can do](#who-pays-and-what-the-relay-can-do) ·
[What the others in a room can see](#what-the-others-in-a-room-can-see) · [Limits in this version](#limits-in-this-version) · [Layout](#layout) · [Development](#development) ·
[Contributing and security](#contributing-and-security) · [Licence](#licence)

## Try it

You need [Node.js](https://nodejs.org) 18 or newer and a recent Claude Code that you have signed in to (`claude` in a terminal).

```
node dist/co-op-mode.cjs doctor     check that Claude Code, and Codex for rooms on OpenAI, are ready on this computer
node dist/co-op-mode.cjs            start, and open the chat in your browser
```

`dist/co-op-mode.cjs` is one self-contained file. Build it with `npm install && npm run build`, or copy it from someone who has.

To look around without spending anything, add `--runner sim`. Replies are canned and no model is called. A message that mentions "markdown" gets a formatted sample back, and one that mentions "linger" holds its turn for half a minute, so that others can line up behind it, and its sender can steer it: the simulated reply says what it took in.

### Installing it, so that starting is a double-click

```
node dist/co-op-mode.cjs install --relay wss://your-relay.example.com
```

This copies the app into `.co-op-mode/app` in your home folder, remembers the relay, and makes a shortcut called Co-op Mode: on the Desktop and in the Start menu on Windows, on the Desktop on a Mac, and in the applications menu on Linux. Then it starts the app. From then on the shortcut starts it, with no command to type and no relay address to remember. A terminal window stays open while it runs; closing it stops the app.

An app installed before the project was renamed lives in `.multiplayer`. The first time it starts as the new build, it moves that folder to `.co-op-mode`, with your settings and your seats in rooms, and swaps its shortcut for one called Co-op Mode. If the folder cannot be moved yet, as on Windows while something has it open, the app carries on from the old folder and tries again the next time it starts.

Nobody but the first person needs the file, though. A relay hands the app out itself: see [Bringing in a second person](#bringing-in-a-second-person).

Started with no `--relay`, the app uses the relay it remembers. `--local` starts a relay on this computer instead, as it does when none is remembered.

## Finding your way around

The start page lists **your rooms**: every room this computer has a seat in on the relay you are using, with who was there and when you were last in it. Pick one to go back to it as the same person. Each card shows the room's code as this computer last heard it. **Forget** takes a room off the list and gives up your seat in it; the room itself is untouched, and its code still lets you in as someone new. A room the relay no longer has, or one you were removed from, is taken off the list when you try to go back to it.

Inside a room the conversation with Claude is in the middle. Down the left are the room's **tools**, and under them the **room chat**, where people talk to each other without calling Claude. The tools:

| Tool | What it shows | Rooms |
| --- | --- | --- |
| Preview | The project, running on your computer, in a frame beside the conversation | with a repository |
| Changes | What each turn changed: its commit, the files in it, and the lines of each file | with a repository |
| Terminal | A box to run your own commands in your container, without spending a turn | with a repository |
| Tasks | A to-do list the room shares with Claude | all |
| Files | Everything attached to a message or shared by Claude | all |
| Visuals | The visuals Claude has drawn, one at a time and full size | all |
| The tab | What each person has sent and what it used | all |
| Settings | The room's model, effort, web access and repository, and the controls to change them | all |

Opening a tool lays it out beside the conversation. Two can be open at once; a third takes the place of the one opened first. A tool that has gained something since you last had it open is marked in the list. Which tools you had open is remembered for each room, in your browser.

The arrow at the top of the left side **folds it away**, room chat included, down to a strip of icons, so the conversation and the open tools get the width. The tools still open from their icons. The chat's icon is marked when someone writes while it is folded, and pressing it unfolds the side again. Folded or not is remembered in your browser.

The conversation with Claude folds away too, with the arrow at its top right corner, so that the open tools get the whole width: a preview, say, while you try it out. It folds down to a strip with a mark on its icon when something has arrived since: a message, a reply, a turn starting or ending, or a note from the app. While Claude is working a small dot breathes under the word "Conversation". Pressing the arrow brings the conversation back as it was; pressing its icon also puts the cursor in the message box. It comes back by itself when you close the last open tool, when a message of yours fails or is not sent, and when you point at something in the preview, since what you picked goes above the message box. Someone else's reply only marks it. It can only be folded while a tool is open, it is remembered in your browser, and on a narrow screen, which shows one thing at a time already, it is not offered.

Typing `/` in the message box lists the same tools as commands, so `/preview` or `/files` opens one without leaving the keyboard. There are also `/attach`, `/stop`, `/chat` (write to the room chat), `/compact` (compact the conversation into a note), `/clear` (close the open tools), `/invite` (copy an invitation link, or the room code on a relay only you can reach), `/leave`, and in a room with a repository `/bring` (bring in commits you pushed yourself) and, once the room has a branch on GitHub, `/pr`. Arrow keys pick one, Enter or Tab runs it, Escape closes the list. Anything else that begins with a slash, such as a file path, is sent as a message.

In a narrow window, or on a phone, the tools become a strip across the top and one thing is shown at a time: the conversation with Claude, the room chat, or one tool. The chat's tab counts the messages you have not seen.

The page is light or dark the way your computer is set. The sun or moon button beside **Leave** switches between the two, and **Light or dark** under **Just for you** in Settings goes back to following the computer. The watch page has the same button; the relay's own pages follow the computer.

## Bringing in a second person

Everyone in a room must reach the same relay. Started with no options, the app runs a relay that only this computer can reach, which is enough to try things out with a second app on the same computer, as in [Try it in two minutes](#try-it-in-two-minutes).

| Where the other person is | What to run |
| --- | --- |
| On your network | You: `node dist/co-op-mode.cjs --lan`. It prints the address to give them. They: `node dist/co-op-mode.cjs --relay <that address>` |
| Anywhere else | Host the relay somewhere public (below). Both: `node dist/co-op-mode.cjs --relay wss://your-relay.example.com` |

One person starts a room and passes on the code. The other enters it under "Someone gave you a code". On a relay that has a password, starting a room asks for it once; see [Hosting the relay](#hosting-the-relay). Joining never needs it, only the code. The code is shown at the top left of the room, with **Copy code** and **Copy invite** beside it, and under **Who can come in** in Settings.

A room has two names. Its **id** is permanent: the room's folders on each computer and its branch in a repository are named after it. Its **code** is what lets people in, and the owner can change it. They look alike, but only the code lets a newcomer join. The id lets in only someone who already has a seat, coming back; to anyone else the relay answers as it would for a code that does not exist. Typing the code of a room you are already in brings you back to your own seat, even a code the owner has changed since you last heard it. Rooms made before codes and ids were separate have their id as their code until the owner changes it.

**Someone who does not have the app yet** gets it from the relay, or, in a room with a host, needs nothing at all. In a room on a relay other people can reach, **Copy invite** copies a link to a page on that relay, such as `https://your-relay.example.com/join#k7m2-x9qd-4hwn`. The page offers two ways in: **Open the room here**, in the browser, with nothing installed (see [From a browser](#from-a-browser-with-nothing-installed)), or the app. It asks the relay whether the room has a host, and puts the browser first when it has one and the app first when it has none. For the app, it shows one line to paste into PowerShell, or into Terminal on a Mac or Linux:

```
& ([scriptblock]::Create((irm 'https://your-relay.example.com/install.ps1'))) 'k7m2-x9qd-4hwn'
curl -fsSL 'https://your-relay.example.com/install.sh' | sh -s -- k7m2-x9qd-4hwn
```

That line downloads the app from the relay, installs it as above, and starts it with the room code filled in, so all that is left is a name. The relay's own address, opened in a browser, shows the same line without a room, and a link to the page for taking part from a browser. For the app they need Node.js 18 or newer and Claude Code, signed in; the install line says so if Node is missing.

The room's code sits after the `#` in the link, in the browser's own page too (`/room#<code>`), and at the end of the line, never in an address the relay is asked for: a browser keeps what follows a `#` to itself, so the code stays out of the access logs of the relay and of any proxy in front of it. Links of the older form, `/join/<room code>`, still work: the relay sends them on to the new one. So do install lines copied before, with `?room=` in them. A link with no code after the `#`, or something that is not a code, opens a page that says the link is incomplete and still shows how to install. The install scripts pass on only a room code, and say so when they were given something else. Setting `CO_OP_MODE_NO_START=1` before the line installs without starting the app, and `CO_OP_MODE_NO_SHORTCUT=1` installs without a shortcut.

### Letting people watch: the watch link

Someone who only wants to read along does not need the app. In **Settings**, under **Watching**, **Make a watch link** (or `/watch`) makes a link to a page on the relay. Whoever opens it, on a phone or anything else with a browser, reads the room as it happens: the conversation with Claude as it is written, the messages waiting their turn with their +1s, the room chat, the task list, and the pictures and visuals in them.

- A watcher cannot write anything. The page has nothing to type into, cannot move a waiting message or give one a +1, and the relay acts on nothing a watcher sends except a request for a picture that is already in the conversation.
- A watcher does not see the files, the Changes tool, the terminal or the preview, and is not given the room's code.
- Anyone in the room can make the link or cancel it, and the app asks before doing either. Both are written into the conversation with the name of whoever did it. The top of the room says that the room can be watched and how many people are watching, for as long as the link exists.
- **Cancel the link** turns away everyone who is watching, and that link never works again. A link made later is a different one.
- The link is the only thing a watcher needs, so give it only to people you would show the whole conversation to. Its secret part comes after a `#`, which a browser keeps to itself, so it never appears in the address the relay or its host is asked for. Up to 25 people can watch a room at once.
- It needs a relay other people can reach. A room on the relay the app starts for itself has nobody to give a link to, and Settings says so.

### Updates

A relay hands out the same build it runs. When the app starts, and once an hour after that, it asks its relay which build that is. If it is a later one than its own, the start page and the top of the room say so, with an **Update and restart** button. Nothing is downloaded until the button is pressed. Then the app fetches the build, checks that every byte is what the relay said it would be, puts it in place of its own file, and starts again. The page that is open carries on by itself, in the room you were in. The build that was replaced is kept beside the new one as `co-op-mode.cjs.previous`.

The button waits while a reply to you is under way. `co-op-mode update` does the same from a terminal. An app that runs its own relay is never offered anything, and neither is a build that is newer than the relay's.

Whoever starts the room picks its model, its effort level, whether Claude may use the web, and whether the room works in a shared repository: Opus 5.5 at medium effort with web access and no repository unless they change it. Every message in that room runs with those choices, whoever sends it, so nobody's turns quietly use something cheaper or dearer than the rest. The choices are shown at the top of the room, and anyone in the room can change them later: see [Changing the room's settings](#changing-the-rooms-settings).

`--lan` also lets you open your own chat page from another device on your network, such as a laptop while the app runs on a desktop. It prints a link for each network address. That link carries the page's secret, and anyone who has it can send messages that run on your Claude Code, so keep it to yourself. The page is plain HTTP, so only use this on a network you trust.

### Hosting the relay

The relay is the same file: `node dist/co-op-mode.cjs relay`. Besides the rooms, it answers a browser at its own address with a page that says how to get the app, hands the app out at `/app/co-op-mode.cjs`, serves the install scripts at `/install.ps1` and `/install.sh`, shows an invitation at `/join#<room code>`, and serves the page for taking part from a browser at `/room`. The scripts and the pages are the same for every room. It reads its own address from each request, so nothing has to be configured for this. It listens on `$PORT` when that is set, which is how hosts such as Render pass the port. Build command `npm ci --include=dev && npm run build` (the tools that build the file are development dependencies, which a host that sets `NODE_ENV=production` leaves out otherwise), start command `node dist/co-op-mode.cjs relay`. Rooms are saved to `./relay-data`; on a host without a persistent disk they are lost when the service restarts.

A relay set up before the rename carries on as it is: the build also writes the same file as `dist/multiplayer.cjs`, the relay also answers at `/app/multiplayer.cjs` for apps that have not updated, and it reads each setting under its old name, starting `MULTIPLAYER_`, when the new one is not set.

`render.yaml` is a Render blueprint with those commands, a health check at `/healthz`, and a persistent disk for the rooms on Render's smallest paid plan. For the free plan, change the plan and remove the disk, as the file says; see [Keeping rooms](#keeping-rooms) for what that costs.

The `Dockerfile` builds the relay into a small image that runs as an ordinary user and saves rooms in `/data`:

```
docker build -t co-op-mode-relay .
docker run -d -p 8787:8787 -v co-op-mode-relay-data:/data co-op-mode-relay
```

Keep `/data` on a volume, as above, or the rooms go with the container. The relay listens on port 8787 inside the container; set `PORT` with `-e` to change it. The image is built without the git history, so its build is stamped with the time it was made instead of a commit.

#### A password for making rooms

Without one, anyone who finds the relay's address can make rooms on it, and use its disk and bandwidth. Set the environment variable `CO_OP_MODE_RELAY_PASSWORD` and making a room needs that password:

```
docker run -d -p 8787:8787 -v co-op-mode-relay-data:/data -e CO_OP_MODE_RELAY_PASSWORD='pick something long' co-op-mode-relay
```

On Render, `render.yaml` asks for it when the blueprint is applied, and it is kept in the dashboard. `--password <text>` does the same and wins if both are set, but anyone who can list the programs running on that computer can read a flag, so prefer the environment variable. An empty value means no password. When it starts, the relay's log says whether making a room needs the password.

- Joining a room needs only its code, as before. The password is asked for only when a room is made.
- The start page shows a box for it when the relay asks for one. The app keeps it in its settings file, beside the keys to your seats, so you type it once per relay. That file, `config.json` in the app's folder, is written so that only your own account on the computer can read it. It is sent to that relay and no other, and only when making a room. The page is never given it back; it shows that one is saved, with **Forget the password**.
- If the relay says the saved password is wrong, because it was changed, the app drops it and the box comes back.
- The relay keeps only a hash of it, and never writes it to its log or to the saved rooms.
- The password has nothing to do with anyone's Claude login.

#### Wrong guesses, and proxies in front of the relay

The relay counts wrong room codes, watch links that open nothing, wrong passwords, and addresses for visuals that open nothing, by network address. An invitation page asking whether a room has a host, and what it runs on, counts as trying its code. After 10 in 10 minutes from one address, it tells that address to wait, and checks no code, link or password from it until the oldest of those 10 is 10 minutes old. Even a right code is turned away while it waits. The page shows the relay's message, which says how long. Someone coming back to a seat they already hold is never made to wait, whatever their address has done. The counts are kept in memory only.

The address is the one the connection comes from. Behind a proxy, such as Render's or a reverse proxy at home, every connection comes from the proxy, so everyone shares one count, and ten typos from anyone make everyone wait. Tell the relay how many proxies sit in front of it with `CO_OP_MODE_TRUST_PROXY` (or `--trust-proxy <n>`); it then reads the visitor's address from the `X-Forwarded-For` header that the nearest proxies wrote. Leave it at 0, the default, when people reach the relay directly: a visitor can put anything in that header themselves.

To find the number, start the relay with it unset and look at its log. When requests come through a proxy it says:

```
Requests are arriving through a proxy (forwarding header naming 1 address). Until --trust-proxy is set, everyone behind it shares one guess limit. Set it to the smallest number this line reports.
```

Each proxy adds one address to the header, and a visitor who adds their own can only make it longer, so the smallest number the log reports is the one to set.

A page in a browser may connect to the relay only from the relay's own address: the watch page and the page for taking part from a browser. A page on any other site is turned away, so that a site someone happens to open cannot make their browser try room codes from their address. The relay compares the site the browser names with the address it was asked for, so a proxy in front of it has to pass the `Host` header on, or set `X-Forwarded-Host`. Render does. If it does not, the relay's log says once that a page was turned away, and the relay's own pages cannot connect. The app and a host are not browsers, and are not affected. The relay says it again only when it sees a smaller one. It names how many addresses, never which. A relay that people reach directly can print this line too, when a visitor sends the header on purpose; leave the setting at 0 there. A number set too high lets a visitor choose their own address and get round the limit.

On Render the number is 1, and `render.yaml` sets it. This was checked against a relay there in December 2026. Connections to the relay, which is how rooms are joined and made and how a watch page reads a room, arrive with one address in the header: with the setting at 1, ten wrong codes from one computer made that computer wait, and with it at 2 they never did. Plain page requests arrive with two addresses, the visitor's and then one of Render's own, so at 1 a wrong address for a visual is counted against Render's proxy instead of the visitor. Only visuals are asked for that way, and their addresses are far too long to guess. One thing was not checked: that a header a visitor makes up and sends on a connection ends up to the left of the address Render writes, as it does on page requests. If Render changes how many addresses it writes, set this to 0 for one deploy and the log line comes back.

### Keeping rooms

The relay saves rooms, their sessions and their attached files in the folder `relay-data` next to where it runs (`--data <folder>` to change it), and loads them again when it starts. Whether that folder survives is up to the host:

- A host that wipes the disk on every restart loses the rooms each time. Render's free plan does this, and also stops a service that has had no traffic for 15 minutes, so on that plan a room is gone soon after everyone leaves.
- For rooms that last, run the relay on a plan that stays up and give it a persistent disk mounted at that folder. On Render that is any paid plan plus a disk with the mount path `/opt/render/project/src/relay-data`. Allow about 3 GB: the relay holds at most 2 GB of attached files.

A room nobody has used for 60 days is removed, with its files.

To start again with an empty relay, delete the folder. Where the disk cannot be reached, as on Render, set `CO_OP_MODE_FORGET_ROOMS_BEFORE` (or `--forget-rooms-before`) to a date and time that has already passed, such as `2026-12-06T02:00:00Z`, and restart the relay: every room made before that moment is deleted with its files, and the log says how many. This cannot be undone. Rooms made afterwards are never touched, so the setting does nothing more if it is left in place, but take it out once it has done its work. Each person's app drops a deleted room from its list the next time it tries to go back to it.

## Who can come in: the owner, removing someone, changing the code

Whoever starts a room is its **owner**, marked as such among the people at the top. In a room made before there were owners, the first person who joined is. Only the owner can:

- **Remove a person.** Click their name at the top, or **Remove** beside it under **Who can come in** in Settings. The app asks first and says what happens. The person's page goes back to the start page, says who removed them, and drops the room from their list. Their seat can never be used again, a message of theirs that is waiting is dropped, and a turn they asked for or were running as the host ends, with the reason in the conversation. If they were the room's host, the room has no host. What they said stays, under their name. **Also change the room's code** is ticked unless you untick it, because with the old code they could walk straight back in as someone new.
- **Change the room's code.** The old code stops letting anyone in at once, and so do invitation links made with it. Everyone in the room stays, and their pages show the new code. People watching are told only that it changed.
- **Hand the room over** to someone else in it, with **Make owner**.

If the owner has not been connected for seven days, anyone who was already in the room when the owner was last there can make themselves the owner from Settings. Someone who came in later cannot, so an old invitation is not a way to take a room over. Each of these is written into the conversation with the names of the people involved.

## Changing the room's settings

The line at the top of a room says what every message in it runs with. Click it, pick **Settings** on the left, or type `/settings`, and the Settings tool opens. Anyone in the room can change anything in it, and each change is written into the conversation with the name of whoever made it.

- **Model, effort, web access and helpers** change the moment you pick another value. They count for everyone, from the next message that starts. A reply already under way finishes with what it started with, and a message waiting its turn runs with whatever the room has when its turn comes. The line above the message box always says which model and effort your next message will use.
- **The repository** can be added to a room that only talked, swapped for another, or taken away. It changes between turns, never while a reply is under way. The conversation carries on, and Claude is told with the next message what changed: that it has a repository now, that `/workspace` holds another project, or that the web is on or off.

When the repository changes, each person's container for the room is removed and made again the next time they need one: on their next turn, or when they open the Preview or the Terminal. Anything in the old container that was never committed is lost with it, which means installed packages and other files git ignores. Everything that was committed is on the room's branch in the repository and stays there. A preview or a terminal command that was running is stopped.

A room keeps one branch of its own in each repository it works in. Go back to a repository the room has worked in before and it carries on from that branch, where it left off. For the same reason the branch to start from only counts the first time: once the room has made a commit in a repository, that cannot be changed for it. The container image can, which is how Claude is given a browser later on: tick the box under **Change repository** and leave the address as it is. The files stay at the same commit and only the container is made again.

The Changes tool lists the commits made in the repository the room is in now. Commits made somewhere else are still in the conversation, on the replies that made them.

### Being called back to the room

A reply can take minutes, and nobody watches a page for minutes. While the page is in the background, its tab is marked with a count and with what happened: Claude answered you, your message got no reply, Claude answered someone else, someone changed the files, or someone wrote in the room chat. The mark goes when you look at the page again.

Under **Just for you** in Settings, each person can switch on more for themselves:

- **Play a sound**, two short notes. Ticking the box plays them once.
- **Show a notification on this computer.** The browser asks for permission the first time. If it refuses, the box goes back and the page says how to allow it.
- **Do the same when Claude answers someone else**, which is on to begin with. That is the moment the turn is free again. With it off, a reply to someone else still marks the tab, and makes no sound and no notification. Your own replies and the room chat always count.

One more switch there is not about being called back: **Show the others when I am writing**, on to begin with. With it off, this browser never tells the room that you are writing (see "Waiting in line").

**Light or dark** is there too: the same as this computer, light, or dark.

These switches are kept in your browser. They change nothing for anyone else and are not written into the conversation.

## How a turn works

1. You press Send. The relay puts you in line and grants the turn lock when it is free, so only one reply runs at a time. Each person can have one message waiting or running at a time, and at most 20 can wait in a room.
2. Your client downloads the room's Claude Code session from the relay and restores it into your own Claude Code sessions folder.
3. Your client runs `claude -p --resume <session>` on your computer. The reply streams to everyone in the room.
4. Your client uploads the updated session and releases the lock. The next sender starts from it.

A turn that fails, is stopped, or loses its connection never uploads anything, so the room's session stays exactly as it was.

### Steering your own turn

While your own turn is running, the message box has a second button, **Send as steer**, beside Send. It adds what you wrote to the turn that is running instead of waiting in line, and Claude reads it after the step it is on: the command it is running or the page it is reading. If Claude had already finished writing when your words arrived, it answers them straight after, and that answer is part of the same reply. `/steer` and your words does the same.

- Only the person who asked for the turn can steer it, wherever it runs, on the host's computer too. Nobody can steer someone else's turn, and a message waiting in line cannot be steered.
- Everyone in the room, and anyone watching, sees what you added, inside the reply where it came in: "Ada added, while Claude was working:". It is written there only once Claude Code has been given it. Words that could not be added, because the turn had just ended or its computer could not take them, come back to your message box with the reason.
- A steer is words only, up to 4,000 characters, and at most 10 in a turn. Files cannot be added to it; send them with your next message.
- It is paid for like the rest of the turn, by whoever pays for the turn.
- It needs a Claude Code that takes its input as stream-json (`--input-format`). An older one says so, and `claude update` fixes it.

### Waiting in line

While a turn runs, the messages sent behind it wait in line, and the line is shown just above the message box, numbered in the order they will run. Each entry shows who sent it, how long it has waited, its whole text (a long one is folded to three lines, with **Show all**), its files, and what it asks for when that is not an ordinary message, such as compacting the conversation.

- **Anyone in the room can change the order** with **Move up** and **Move down**, on anyone's message. The running turn cannot be moved. Each move is written into the conversation with who made it, such as "Hunter moved Dana's message ahead of yours."
- **+1** on someone else's message shows that you want it too. It moves nothing by itself; the count is on the button, and who gave it is in the button's description.
- **Withdraw** is on your own message, and puts its text back in the message box.
- **Edit** is on your own message too, while it waits, and changes its words and nothing else: its files, what it points at, its place in the line and its +1s stay as they are. Save with Ctrl+Enter (Command+Enter on a Mac), or Escape to leave it as it was; Enter alone starts a new line. Everyone sees the new words as soon as you save them, with "edited" beside your name, and they are what Claude is given. A message that compacts the conversation, starts it afresh or brings in commits cannot be edited; withdraw it and ask again. If your message starts before the change reaches the relay, it runs with the words the room already had, the page says so, and your new words are put in the message box. The same happens to words you had not saved yet, if it starts while you are editing.
- A message leaves the line, with its +1s, when it starts, when it is withdrawn, when its sender is removed from the room, and, in a room without a host, when its sender's app disconnects. A +1 from someone who is removed is dropped too.
- The line is first come, first served until someone moves something.

While someone writes to Claude, the others see a quiet line over the message box, "Sam is writing to Claude…", so that two people do not ask for the same thing. It goes a few seconds after they stop typing, and when they send, empty the box or leave. The room chat has the same line for its own box. It says only that someone is writing, never what.

After a room's first turn, only what a turn added to the session is uploaded, and a computer that already holds an earlier copy downloads only the rest.

A turn can be stopped by its sender at any time. Anyone else in the room can stop it once it has run for two minutes, and every turn is stopped by its sender's app after 30 minutes. A turn whose computer goes silent for 30 seconds is ended by the relay.

### Watching a turn run

While Claude replies, everyone in the room, and anyone watching, sees what it is doing under the words it has written so far:

- **Steps.** Each thing Claude does, such as a command, a file read or a search, is a line. It turns while it is going, with a clock that counts up, and gets a tick and the time it took when it is done, or a cross if it did not work. The last five are in view and the earlier ones are folded away above them.
- **Thinking.** When nothing has arrived for a few seconds and no step is going, a line says Claude is thinking, and for how long. So a command that has finished no longer looks as if it were still running.
- **The turn's clock.** The top of the reply says how long the turn has run.
- **A turn that has gone quiet.** After three minutes with nothing new, the page says so, and says what it does know: the sender's app is still answering the relay, which would end the turn within half a minute if it stopped. It cannot tell a long think or a long command from a stuck one; the sender can stop the turn at any time, and anyone else after two minutes.
- **Helpers.** In a room that allows them (see "Subagents and workflows"), each subagent or workflow Claude starts gets a line of its own: started, the step it is on while it works, then done or stopped, with how long it took. Opening a helper shows its last steps and what it reported back to Claude. When the reply is finished, the helpers stay folded under it, so what each did and reported can still be read.

The times are the relay's, so two people looking at the same turn read the same clocks, give or take a second, even if one computer's own clock is off. Someone who joins or reloads part-way gets the steps so far.

If a session cannot be resumed on someone's computer, their client replays the conversation as text into a fresh session and the room carries on from that one. The reply says when this happened.

## Talking to each other: the room chat

The room has two boxes to write in, and they go to different places.

- The box under the conversation goes **to Claude**. Sending it takes a turn, which runs on your account.
- The box at the bottom left goes **to the room**. Claude is not called, nothing is spent, and you can write while someone's turn is running.

Claude does read the chat, at one remove. When someone sends it a message, it is also given what was said in the chat since the last message it answered, marked as chat between the people and not as requests to it. So you can settle something among yourselves and then write "do it the way we said". The conversation notes under such a message how many chat messages went with it, and a line across the chat shows how far Claude has read. If a turn fails, the chat that went with it is given again with the next one.

Chat is kept with the room like everything else, and everyone in the room sees all of it. Up to 150 messages, and about 24,000 characters, go to Claude with one message; older chat than that is left out and Claude is told so.

## The task list

**Tasks** is a to-do list everyone in the room can add to, tick off, and remove from. Each task has a number.

Claude is shown the list with every message, once there is anything on it, and can change it: it adds tasks, ticks them off, rewords and removes them, when someone asks or when its own work in a reply finishes one. In the conversation that shows as a line such as "Claude changed the task list: added 1, finished 1", and the list itself changes for everyone. A room holds up to 200 tasks.

## Compacting the conversation

Every message to Claude makes its sender's account re-read the whole conversation, so a long conversation gets expensive and, eventually, too long to continue. **Compact**, by the message box, in the tab, or with `/compact`, deals with that. The button says how many tokens the conversation has reached, and is there once Claude has answered at least once and no turn is running.

- Claude writes a note of where things stand: what you are working on, what was decided, what is open. You can say what the note must be sure to keep. Writing it takes a turn on your account, and reads the conversation one last time.
- From then on the conversation continues from that note. Everything said before stays in the room for people to read, with a line marking where Claude stopped re-reading it.
- The files in a shared repository, the task list and the room chat are not touched. The next message to Claude starts a new Claude Code session that opens with the note.
- If Claude cannot write the note, as when the conversation has already grown too long for it to read, you can start afresh without asking it: what you write yourself is carried over instead, or nothing.
- This is the room's own way of compacting, not Claude Code's `/compact`: the note is an ordinary reply that everyone can read, and the next message starts a new Claude Code session from it.

## Web access

In a room with web access Claude gets two tools, web search and page reading, and nothing else. A search runs on Anthropic's side. A page read is made from the sender's own computer, so the website sees that person's internet address.

- While Claude searches or reads, everyone in the room sees what it is doing, and each reply says how many searches and pages it took.
- Research turns cost more than plain chat, and the sender pays. What Claude found also stays in the conversation, so every later message from anyone re-reads it.
- Claude Code refuses to read `localhost` and names without a dot. The app also refuses the private address ranges and common home and office network names, so one person's message cannot point Claude at a device on another person's network. This is a best-effort block on names and addresses, not a firewall.
- A web page can contain text written to manipulate Claude. Claude is told to treat pages as information only, but no instruction makes that certain. The most such a page could reach is this conversation, because Claude has no other tools here.

## Subagents and workflows

Claude can hand parts of a turn to helpers of its own. A room starts with this off. **Helpers** in Settings turns it on, in two steps:

- **Subagents.** Claude may start a helper for one part of the work, such as running the tests while it reads the code, or looking into three things at once. Each helper works in its own context and reports back to Claude.
- **Subagents and workflows.** Claude may also write a workflow: a script that runs several helpers and gathers what they find. That suits the same check across many files, or findings that need cross-checking.

What it means for the room:

- **Cost.** Everything a helper reads and writes is charged to whoever sent the message, on top of the reply itself. A turn with subagents can use several times as much of a plan, and a workflow more than that. The header and the line above the message box say when helpers are on, and each reply says how many it used.
- **Claude decides.** With the setting on, Claude uses helpers when it judges the work divides, and is told to do small things itself. Asking for them in the message ("use subagents for this", "run a workflow over every file in src") works too.
- **What the room sees.** While the turn runs, each helper has a line under the reply that says whether it has started, what it is doing, and when it is done; opening it shows its steps and what it reported to Claude. The helpers stay with the finished reply (see "Watching a turn run"). Only Claude's own words become the reply.
- **Same tools, same walls.** A helper gets what Claude has in the room and nothing more: the web if the room has it, and in a room with a repository the tools that act inside the container. Claude Code's own tools for the computer it runs on are left out and refused by name, for helpers as for Claude. If one is called all the same, the app ends the turn on the spot and shares nothing from it.
- **Limits the app sets.** At most four helpers work at once, a helper cannot start helpers of its own, and Claude is asked to keep a workflow under five agents unless someone asks for more. Everything has to finish inside the turn, which is stopped after thirty minutes: a workflow cannot be picked up later, or by the next person.
- **In a room with a repository** all helpers work in the sender's one container, on the same files. Claude is told not to have two of them change the same file.
- **Different computers.** The setting is the room's, but each turn runs on the sender's Claude Code. One that is too old for workflows, or does not offer helpers at all, still takes its turn without them, and the reply says so. On some plans workflows are off until switched on; the app switches them on for turns in a room that allows them.

Starting the app with `--keep-stream` keeps what Claude Code printed during the last turn of each room in `last-turn.jsonl`, in the room's folder under the app's data folder on your own computer. It is there for finding out why a turn went as it did, and nothing reads it back.

## A host: one computer runs every turn

A room usually works as described above: each turn runs on the computer of the person who sent it. A room can instead have a **host**, one computer that runs every turn, whoever asked.

- **What it is for.** Nobody else needs Claude Code or Docker, or needs their computer to stay on. A turn carries on when its sender closes their laptop. The room has one copy of its files.
- **Who pays.** The host does, on an **API key**. A host signed in with a Claude plan refuses to host: a plan is for its own subscriber, and a host runs turns that other people asked for. Claude Code says how it is signed in (`claude auth status`), and the app asks it when the host starts and again before each turn it runs for someone else. The app still never reads, stores or sends a key.
- **What the others see.** The message box says where a message will run and that the host's key pays. Replies say "Claude, on the room's host, Boat, for Hunter". The people list marks the host. The tab lists what the host's key has paid, by who asked.
- **A limit.** The host spends at most a set number of dollars in the room in any 24 hours, by Claude Code's own cost figure for each reply. Past that, a message is turned down and everyone reads why. Its owner can raise it.
- **When the host is away,** messages wait for it, and the room says so. A message that is waiting needs nothing more from its sender. The relay keeps the line, in its order and with its +1s, across a restart of its own.
- **Going back.** Anyone in the room can stop using the host, in Settings. Each message then runs on its sender's own computer and account again, and the conversation carries on from where it was.
- **Stopping a turn.** Whoever asked can stop their turn at any time, and so can the person at the host. Anyone else can after two minutes, as for any turn.

**Signing a computer in to host.** A Max, Ultra or Team plan comes with a monthly API credit, which Anthropic's help page says pays for `claude -p` on a key from the Console organization linked to the plan. To host on it, or on any key from Anthropic's Console, open the room's Settings and, under "Where turns run", press **Sign in for hosting**. Claude Code opens its own sign-in page in your browser; finish signing in there. Settings then says how this computer is signed in for hosting, and offers **Host this room on this computer**, with the most it may spend in any 24 hours. Every message anyone sends is paid by the key, so set a spend limit for the key in the Console as well.

- The sign-in is Claude Code's own, kept in a folder of its own: `host-claude` in the app's data folder, so `~/.co-op-mode/host-claude` unless the app was started with `--data`. Only the turns this computer runs as a room's host use it. Your usual Claude Code sign-in stays as it is, and your own messages in rooms you do not host still run on it.
- The app never sees the key. It starts `claude auth login --console` for that folder, links to the sign-in page Claude Code names when the page is on one of Anthropic's own sites, and asks `claude auth status` every two seconds until it says it is signed in. A sign-in left unfinished is stopped after ten minutes, and **Cancel** stops it sooner.
- A Claude plan signed in there is refused for hosting. **Sign out of hosting**, in the same place, runs `claude auth logout` for that folder and for no other.
- Hosting stops while the app is closed, and messages to Claude wait until it is back.

**Hosting from a computer with nobody at it.** Sign it in from a terminal, in the same folder. This is also the way when the sign-in page asks you to paste a code, as it does when the browser cannot reach Claude Code on the same computer:

```
set CLAUDE_CONFIG_DIR=%USERPROFILE%\.co-op-mode\host-claude      (Windows; on macOS or Linux: export CLAUDE_CONFIG_DIR=~/.co-op-mode/host-claude)
claude auth login --console
```

Then start it as the room's host:

```
co-op-mode host --relay wss://your-relay --room k7m2-x9qd-4hwn --name Boat --limit 10
```

`co-op-mode host` uses `host-claude` in its data folder. `--claude-config <folder>` names another folder, for this and for every turn the app runs.

It joins the one room, runs its turns, and takes newer builds from its relay by itself, between turns. `--room` is the room's code, as Settings shows it under "Who can come in". A host already in the room carries on when the owner changes the code, and the owner can remove a host like anyone else, which ends its hosting.

With a host, the others need nothing installed: see [From a browser](#from-a-browser-with-nothing-installed).

Not built yet: opening the host's preview from another computer, each person paying for their own turns on the host with a key of their own, and a service file to start the host with its computer. The design is in `docs/host-mode.md`.

`--machine` tells a host that its whole computer belongs to the room, as a machine in the cloud does: a room with a repository then works in `/workspace` on the computer itself, with no Docker. (A room hosted in the cloud has no repository yet, so there this is for when it can.) Anywhere else, leave it out.

## From a browser, with nothing installed

In a room with a host, nobody but the host needs anything installed. Anyone with the room's invitation can take part from a browser, on a computer or a phone: the relay serves the page, and the page is their seat in the room. It is the same room page the app shows, without the parts that need a computer of one's own.

- **Getting in.** The invitation link offers **Open the room here**, which opens `/room#<code>` on the relay. Give a name and join. The relay's own address links to the same page, at `/room`, where you can join with a code or make a room. The invitation asks the relay what the room runs on, and says what each way in needs for it: nothing but the page while the room has a host, and for the app, Claude Code or Codex. For a room [hosted in the cloud](#hosting-rooms-in-the-cloud) it says so: nothing is needed in a browser, and the room's machine may be asleep, which the first message wakes.
- **What you can do.** Read the conversation as it is written. Send messages to Claude, or to Codex in a [room on OpenAI](#rooms-on-openai), with files and pictures. Use the waiting line: edit or withdraw your own message, give someone else's a +1, move any of them. Stop your own turn, or add to it with **Send as steer**, while it runs on the host (not in a room on OpenAI, where nobody can). Talk in the room chat. Use the task list, the files, the visuals and the tab. Change the room's settings, and your own under **Just for you** (sounds, notifications, the sign that you are writing, light or dark). Make or cancel a watch link. Leave. As the room's owner, remove people, change the code and hand the room over.
- **Where your messages run.** On the room's host, paid by its API key, like everyone else's. The message box says so. A browser never runs a turn and never offers to host.
- **A room with no host.** You can read, talk in the room chat and send messages to Claude, and the message box says plainly that they wait in line until the room has a host, or until someone with the app sends them from their own computer. Someone with the app sees **Send it from my computer** on your waiting message: pressing it makes the message theirs, in the same place in the line and in your words, and it runs on their computer and their account. Everyone reads who did that. A message from a browser stays in line when you close the page, and messages from people with the app run past it on their own computers.
- **What needs the app.** Hosting, the preview of a shared repository, the terminal, the Changes tool, bringing in your own commits and catching up with the base branch. The browser leaves them out, and Settings says so in one sentence.
- **Your seat.** The browser keeps your key to each room you join, with your name and the room's code, in its own storage for the relay's address. Loading the page again, or picking the room from **Your rooms** on its start page, brings you back as the same person. If that storage is cleared, or you come from another browser, or a private window that keeps nothing, you join again as someone new: the start page and the invitation say so. The old seat stays in the room's list of people, away, until the owner removes it. **Forget** on the start page gives the seat up. A seat can be open in one window at a time: opening it in a second closes it in the first, which says so.
- **In a room on OpenAI** it works the same way. The host runs every message on Codex, signed in for hosting with an API key from OpenAI, and what it spends is worked out from OpenAI's prices, as for everyone in the room. The page offers only OpenAI's models and efforts, has no **Send as steer**, and turns away a PDF with the same sentence as the app. **Send it from my computer** runs the message on the taker's own Codex, so it needs Codex there, signed in, as for their own messages.
- **Making a room from a browser** offers the same choice as the app under **Runs on**, Claude or OpenAI, with the same models, efforts and rules, and follows the same rule as the app: on a relay with a password for making rooms, the page asks for it. The browser never keeps it, so it is asked for each time. A room made from a browser has no host until someone with the app hosts it, and the page says so, unless it is [hosted in the cloud](#hosting-rooms-in-the-cloud): on a relay whose cloud service is connected, the page offers **In the cloud** or **On a host** under **Where its messages run**, with the cloud picked to begin with. A room in the cloud has its own machine as its host from the start, so nobody needs anything installed, the person who made it included. Where the relay's cloud service has the GitHub App, it can work in a repository on GitHub [through the app](#through-the-co-op-mode-github-app), connected from the same page, in a window that opens for GitHub's sign-in; elsewhere it only talks, and while the cloud is picked the repository part is hidden and the page says why.
- **Pictures.** A picture over 3.5 MB is sent scaled down to 1568 pixels on its long side, for the room and for Claude or Codex alike, because a browser keeps no copy of its own for them. In a room that only talks, a file they could not be shown is refused, as in the app.
- **Taking part, not watching.** The [watch link](#letting-people-watch-the-watch-link) only reads, and needs no code. This page takes part, and needs the room's code: anyone who has it can come in, from a browser as from the app.
- It needs a relay other people can reach, built from this version or later: a relay started from source has no such page, and its invitation offers only the app. What the page keeps and how it is protected is in [SECURITY.md](SECURITY.md).

## Rooms on OpenAI

A room can run on OpenAI's models, with OpenAI's Codex, instead of on Claude. Whoever makes the room picks, under **Runs on** on the start page. The choice is kept for the life of the room, because a conversation belongs to one program: to change it, make a new room. Rooms made before there was a choice run on Claude.

The room shows what it runs on beside the model, at the top of the room and on the watch page. Its replies say "Codex" where a Claude room says "Claude". Settings (also `/settings`) offers only OpenAI's models, at the efforts each takes, and the relay turns down any other model or effort.

**What each person needs.** To send a message in a room on OpenAI, you need Codex, installed and signed in on your computer:

```
npm install -g @openai/codex
codex login
```

`node dist/co-op-mode.cjs doctor` says whether it is ready. In a room with a host you need neither Codex nor Claude Code, and you can take part [from a browser](#from-a-browser-with-nothing-installed), with nothing installed. To read along you need only the app, or a watch link.

**Plans and keys.** Your own messages run on your own Codex sign-in, a ChatGPT plan or an API key, whichever Codex uses. The app asks Codex only which of the two it is, and never sees a key. Codex reports tokens, not dollars:

- On an API key, the reply and the tab show dollars worked out by the app from OpenAI's published prices, and say "by OpenAI's prices". It is an estimate: web searches cost a little more, and prices change.
- On a ChatGPT plan, they show the tokens and "on a ChatGPT plan", and no dollars. The turn counts against your plan's limits.

**Hosting a room on OpenAI.** It works as for Claude (see [A host](#a-host-one-computer-runs-every-turn)), and the same rule holds: a host runs other people's messages, so it must be on an API key from OpenAI's API platform. A computer signed in for hosting with a ChatGPT plan refuses to host. Set a spend limit for the key on the platform first.

- Codex keeps the sign-in for hosting in a folder of its own, `host-codex` in the app's data folder, so `~/.co-op-mode/host-codex` unless the app was started with `--data`. Your own Codex sign-in stays as it is, and your own messages in rooms you do not host still run on it.
- Codex signs in with a key only from a terminal, where it reads the key itself, so Settings has no sign-in button for it. Under "Where turns run" it shows the command to run, with this computer's folder in it, and a **Check again** button. In a terminal where `OPENAI_API_KEY` holds the key, the command is:

  ```
  printenv OPENAI_API_KEY | CODEX_HOME=~/.co-op-mode/host-codex codex login --with-api-key
  ```

  On Windows, in PowerShell:

  ```
  $k = $env:CODEX_HOME; $env:CODEX_HOME = "$HOME\.co-op-mode\host-codex"; $env:OPENAI_API_KEY | codex login --with-api-key; $env:CODEX_HOME = $k
  ```

- Once Codex is signed in there with a key, Settings offers **Host this room on this computer**, with the most it may spend in any 24 hours, by the same estimate. **Sign out of hosting** runs `codex logout` for that folder and no other.
- `co-op-mode host` hosts a room on OpenAI too, once that folder is signed in.

**What does not work yet.**

- A shared repository. A room on OpenAI only talks, and says so where a repository would be picked. Make a Claude room for that.
- Subagents and workflows.
- Steering. Codex takes a message only when its turn starts, so there is no **Send as steer**. Send what you wanted to add as a message once the turn is done.
- PDFs. Attach the pages as pictures, or the text as a text file.
- [Hosting in the cloud](#hosting-rooms-in-the-cloud). A room's machine in the cloud runs Claude only, for now. Picking OpenAI on the start page, in the app or in a browser, turns the cloud off and says why, and the relay refuses a room on OpenAI in the cloud with the same sentence. A room on OpenAI can still have a host on someone's computer, and then a browser needs nothing installed.
- The models offered are those Codex 0.174.0 lists. A newer Codex may know models this list does not.

**What stays on your computer.** Codex runs with no command line and cannot write files. It runs without your own `config.toml`, so without your MCP servers, profiles and providers, and without your rules, hooks, skills, plugins, apps and memories. A `$name` or `@name` in what people write does not call a skill or plugin on the computer running the turn. Codex does read your personal `AGENTS.md` (in `~/.codex`) during your own turns, whatever it is told, so it can shape your replies; its text is taken out of the session before the session is shared.

How it works, with the places in Codex's source it was read from, is in [docs/openai.md](docs/openai.md).

## Hosting rooms in the cloud

Whoever runs a relay can also run its **cloud service**, `co-op-mode cloud`. A room made with **Host it in the cloud** ticked then gets a machine of its own, a Linux VM at [Boat](https://boat.dev), which runs every turn in the room as its host. Nobody in the room needs anything installed: they can take part [from a browser](#from-a-browser-with-nothing-installed), and a room can be made in the cloud from a browser too. Nobody's own account pays: the operator's API key does, up to limits the operator sets. The design, what was read to build it, and the order of events are in [docs/cloud.md](docs/cloud.md).

- **Claude rooms only, for now.** A room's machine runs Claude Code and not Codex, so a room on OpenAI cannot be hosted in the cloud: picking OpenAI on the start page turns the cloud off and says so, and the relay refuses the two together with "A room on OpenAI cannot be hosted in the cloud yet: the cloud runs Claude rooms only, for now." On a room's machine the app does not run Codex at all.
- **A repository only through the GitHub App.** A room's machine holds nobody's git sign-in, by design. Where the cloud service has the operator's GitHub App, a room in the cloud can have a repository on GitHub [through the app](#through-the-co-op-mode-github-app): pick the cloud and the repository's address on the start page, start the room, and connect it in the window that opens; its machine then clones and pushes through the cloud service's git proxy, and nobody in the room needs access of their own. The relay refuses any other repository to a room in the cloud, with "A room hosted in the cloud works in a repository only through the Co-op Mode GitHub App, since its machine holds nobody's git sign-in. Connect one with GitHub, in Settings, once the room is made." Where the cloud service has no app, a room in the cloud only talks: picking the cloud hides the repository part and says why, and the relay refuses one with "A room hosted in the cloud cannot work in a shared repository yet: its machine cannot push, so it only talks, for now."
- **Who can make one.** Only people who have the relay's room-making password, on a relay that has one and whose cloud service is connected. The start page offers it only then: in the app as **Host it in the cloud**, a box to tick, and in a browser as **In the cloud** under **Where its messages run**, picked to begin with, since a room made from a browser otherwise has no host. Joining needs only the code, as for any room.
- **What the others see.** The room's host is "Cloud", the room's machine in the cloud. The message box says whoever runs the relay pays, and how much the room may spend in any 24 hours. Replies say "Claude, on the room's machine in the cloud". The people list tags it "asleep" or "waking up" while it is not awake, in the app, in a browser and on the watch page alike. In a browser, Settings says that one's own messages run there too.
- **Sleeping.** The machine is stopped after 15 quiet minutes, and costs nothing while stopped. A message wakes it in a few seconds (a minute or so the very first time, while the machine is set up), and the room says so while it wakes. The conversation, the line of waiting messages and the tab are on the relay as always; the machine keeps its files while it sleeps.
- **Limits.** Each room may spend the operator's daily limit in any 24 hours, counted from the model API's own figures for each request; past it, a message fails and the room reads why. The service also has a monthly limit for all rooms, and a cap on machines awake at once: past it, a message waits for a machine to come free, and a machine that has been idle a while is put to sleep early to make room.
- **If the machine dies** in the middle of a turn, the turn ends with a plain message and nothing is run again by itself. The next message starts the machine again. If Boat no longer has it, a new one is made: only what was never committed, such as installed packages, is lost.
- **Ending it.** Anyone in the room can stop hosting it in the cloud, in Settings. That is for good: each message then runs on its sender's own computer, and the room's machine is deleted. Messages from a browser then wait until someone with the app hosts the room, and Settings in a browser says so before anyone presses it.
- **No key in the machine.** Claude Code there reaches the model through the cloud service, with a token for that one room, which opens nothing else and is replaced each time the machine is made. The operator's key stays in the cloud service.
- **The room's commands run apart from its host.** On the machine, Claude Code and every command it runs run as a user of their own, with no sudo, which cannot read the room's seat or anything else of the host app's. See [docs/cloud.md, "The VM"](docs/cloud.md#the-vm).

### Running the cloud service

It is the same file: `node dist/co-op-mode.cjs cloud`. It needs a public HTTPS address, because the rooms' machines reach its model proxy at `<address>/model`, and a persistent disk for its record of rooms, machines and spending. `render.yaml` has it as a second service, `co-op-mode-cloud`, on Render's smallest paid plan with a 1 GB disk. Do not run it on a plan that sleeps: while it is down, nothing puts machines to sleep, and Boat's own auto-stop, three hours after a machine starts, is the only backstop.

The steps, in order, are in [docs/cloud.md, "Setting it up"](docs/cloud.md#setting-it-up-the-operator): a Boat account and API key (with no AI keys or GitHub connected to that account), an Anthropic API key in a Console workspace of its own with a spend limit, a shared secret for the relay and the service, the relay's password, then the service. Open `<address>/status` to see the rooms, the machines awake and the spending, behind its own password.

Every setting it reads. Secrets are read from the environment only, and the two keys are removed from the program's environment once read.

| Setting | What it is | Default |
| --- | --- | --- |
| `CO_OP_MODE_CLOUD_RELAY` (or `--relay`) | The relay to serve, such as `wss://your-relay.example.com` | needed |
| `CO_OP_MODE_CLOUD_URL` (or `--url`) | This service's own public address, such as `https://co-op-mode-cloud.onrender.com` | needed |
| `CO_OP_MODE_CLOUD_SECRET` | A long random string, the same as the relay's. `openssl rand -hex 32` makes one | needed |
| `ANTHROPIC_API_KEY` | The key every cloud room spends | needed |
| `BOAT_API_KEY` | The Boat API key the machines are made with | needed |
| `CO_OP_MODE_CLOUD_STATUS_PASSWORD` | The password for `/status`; without it the page is off | none |
| `CO_OP_MODE_CLOUD_ROOM_LIMIT` | Dollars a room may spend in any 24 hours | 5 |
| `CO_OP_MODE_CLOUD_MONTHLY_LIMIT` | Dollars all rooms together may spend each calendar month (UTC) | 50 |
| `CO_OP_MODE_CLOUD_MAX_VMS` | Machines awake at once | 3 |
| `CO_OP_MODE_CLOUD_IDLE_MINUTES` | Quiet minutes before a machine is put to sleep | 15 |
| `CO_OP_MODE_CLOUD_VM_SIZE` | Boat's machine size: `small`, `default`, `large` | `small` |
| `CO_OP_MODE_CLOUD_BACKSTOP_HOURS` | Boat's own auto-stop, from when a machine starts, moved on while a room is busy | 3 |
| `CO_OP_MODE_CLOUD_DATA` (or `--data`) | Where its record is kept | `./cloud-data` |
| `PORT` (or `--port`) | Port to listen on; with `PORT` set it listens on all addresses | 8788 |
| `CO_OP_MODE_TRUST_PROXY` | Proxies in front of it, for counting wrong status passwords by address, as for the relay | 0 |
| `BOAT_API_URL` | Boat's API | `https://boat.dev/api/v1` |
| `CO_OP_MODE_CLOUD_ANTHROPIC_URL` | The model API | `https://api.anthropic.com` |
| `CO_OP_MODE_GITHUB_APP_ID` | The GitHub App's ID, from its page on GitHub, for repositories [through the app](#through-the-co-op-mode-github-app). Not secret | none |
| `CO_OP_MODE_GITHUB_CLIENT_ID` | The app's client ID. Not secret | none |
| `CO_OP_MODE_GITHUB_APP_SLUG` | The app's name in its address, `github.com/apps/<slug>`. Not secret | none |
| `GITHUB_APP_CLIENT_SECRET` | The app's client secret. Read once and removed from the environment | none |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Where the app's private key is, a `.pem` file, such as a Render secret file at `/etc/secrets/github-app.pem` | none |
| `GITHUB_APP_PRIVATE_KEY` | Or the key itself, PEM text (`\n` for line breaks is taken). Read once and removed from the environment | none |
| `CO_OP_MODE_GITHUB_API_URL`, `CO_OP_MODE_GITHUB_URL` | GitHub's API and GitHub itself, for a test against a stand-in | `https://api.github.com`, `https://github.com` |

The relay reads one setting for it: `CO_OP_MODE_CLOUD_SECRET`, the same secret. A relay without it, or without a password for making rooms, makes no cloud rooms.

The GitHub App's settings are all or nothing: with none of them, the service runs without the app, as before; with some and not all, it does not start, and says which are missing. The order to set them up in, from generating the private key and client secret on the app's page to putting them in Render and checking, is in [docs/cloud.md, "The operator's setup, for the GitHub App"](docs/cloud.md#the-operators-setup-for-the-github-app).

### What it costs

From Boat's and Render's published prices, read in December 2026 (sources in `docs/cloud.md`):

- **A machine:** $0.018 an hour awake for Boat's `small` (2 CPUs, 4 GB), $0.036 for `default`; nothing while asleep, and its disk is kept free for at least 14 days. A room used 3 hours a day is about 100 hours a month: $1.80 on `small`. Boat's cheapest plan is $20 a month and comes back as machine time, so a few rooms cost **$20 a month** in all.
- **The cloud service on Render:** $7 a month for the smallest paid instance, and $0.25 a month for its 1 GB disk.
- **The model:** most of it, and what the limits bound. At Opus 5.5's prices a turn in a conversation of 100,000 tokens is about $0.20 when the cache is warm and $0.70 cold. With the defaults, at most $5 a room a day and $50 a month in all.

## Visuals

Claude can show the room a visual: a chart, a diagram, a mockup or a small interactive demo, drawn with HTML and displayed in the conversation. Ask for one in words ("show that as a chart"). "Show the code" under a visual shows what Claude wrote, and "Open on its own" gives it a tab to itself.

What Claude writes may have been shaped by a web page it read or by something another person said, so a visual is never trusted. Each one runs in a sealed frame: it cannot see the rest of the page, read anything stored by the app, open windows, or load or send anything over the network. The price is that a visual cannot use outside libraries, fonts or pictures; everything in it has to be written inline.

To try it without a model, start with `--runner sim` and send a message containing the word "visual".

## Attaching files

Use "Attach files", drop files onto the chat, or paste a picture into the message. A message can also be nothing but files.

| Kind of file | What Claude gets |
| --- | --- |
| Pictures (PNG, JPEG, GIF, WebP) | Claude sees the picture. A large one is scaled down to 1568 pixels on its long side for Claude; the room still gets the original. |
| PDFs up to 4 MB | Claude reads the PDF, pages and pictures included. |
| Text of any sort up to 200 KB (code, CSV, Markdown, JSON and so on) | The text is pasted into the message. |
| Anything else, and PDFs or text files over those sizes | Only in a room that works in a shared repository, where every attached file is placed in the container and Claude opens it with its tools. A room that only talks refuses the file and says why. |

What a file is gets decided from its contents, not its name.

- Limits: 10 MB a file, 10 files a message, 100 MB a room.
- Everyone in the room can see attached pictures and save any attached file. A click or a tap on a picture opens it large over the page, with buttons to open it in a tab or save it; Escape, Close, or a click beside it puts it away.
- Pictures and PDFs become part of the conversation, so every later message from anyone re-reads them, on that sender's account. A picture costs about as much as a page of text; a long PDF costs much more.
- In a room with a repository, attached files go to `/uploads` in the container, on every sender's computer. That folder is outside the repository, so an attached file is only committed if Claude is asked to copy it in.
- The relay keeps the files, for as long as it keeps the room (see "Keeping rooms").

## Working in a shared repository

Start a room with "Work in a shared repository" and give it a repository address. Everyone in the room needs:

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or another Docker engine), running.
- Git, signed in so that `git ls-remote <address>` works in a terminal without asking for anything.
- Permission to push to the repository, unless the room reaches it [through the Co-op Mode GitHub App](#through-the-co-op-mode-github-app).

`node dist/co-op-mode.cjs doctor` says whether Docker and git are ready.

What happens on a turn:

1. Your app starts the room's container on your computer if it is not running. The first time, it downloads the container image (`node:22-bookworm` unless the room chose another), which can take a few minutes.
2. Git on your computer fetches the commit the room's files are at and hands it to the container. The files are checked out at `/workspace`. Anything a failed turn left behind is thrown away first.
3. Claude Code runs on your computer as usual, with its own file and command tools switched off. It gets four tools from this app instead: run a command, read a file, write a file, edit a file. Each one acts inside the container.
4. When the reply is finished, every change under `/workspace` becomes one commit. Git on your computer pushes it to the room's branch, `co-op-mode/<room id>`, and your app tells the relay the commit ID. The next person's computer starts from that commit.

Rooms made before this version keep their branch's old name, `multiplayer/<room id>`, where their commits already are. The room's branch starts from the repository's default branch, or from the branch the room's creator named. The app never pushes to any other branch. Merge the room's branch yourselves when you are happy with it; replies link to their commits when the repository is on GitHub.

What crosses between computers is only what git tracks. Files that `.gitignore` leaves out, such as `node_modules`, stay in each person's container, so each computer installs dependencies for itself. Each turn also starts with the container's processes as the last turn on that computer left them, not as another person's computer had them.

### Through the Co-op Mode GitHub App

On a relay whose [cloud service](#hosting-rooms-in-the-cloud) has the operator's GitHub App, a room's repository on GitHub can be reached in one of two ways. The start page and Settings offer both, under **How everyone reaches it**:

- **Everyone pushes with their own access**: as above, git on each computer signs in by itself. The default.
- **Through the Co-op Mode GitHub App**: the app fetches the repository and pushes the room's branch for everyone, so nobody in the room needs access of their own, or a GitHub account at all. Private repositories work the same way.

To connect one, pick the second way with the repository's address, and **Start a room** (or, in Settings, **Connect through GitHub**). A window opens with the cloud service's page, which says what connecting means; **Continue to GitHub** takes you to GitHub's sign-in, and, if the app is not on the repository yet, to its install page, where you pick the repository. Then GitHub sends you back, the page says **Connected**, and the room's page changes by itself: the log and Settings say the repository goes through the app, and who connected it, by their GitHub name. Whoever connects it has to be able to push to it: the cloud service asks GitHub, with their sign-in, and then forgets the sign-in. Someone who can only read it is told so, and nothing is connected. While it waits, the room's page shows a strip with **Start again** and **Stop waiting**; if the browser does not let the page open a window, the strip has the link instead.

What then holds:

- Everyone's app fetches the repository and pushes the room's branch through the cloud service's git proxy, with a pass from the relay that lasts ten minutes and is given to git for one command at a time. It is never written into anyone's git settings.
- Through the app, only the room's own branch can be pushed to, and it cannot be deleted. A push to any other branch or tag is refused, in git's own output: `remote: Co-op Mode: Through the Co-op Mode GitHub App, this room can push only to its own branch, co-op-mode/<room id>, and main is not it. Nothing was pushed.`
- Fetching reaches the whole repository, every branch, for everyone in the room. Connect a repository through the app only if everyone in the room may read all of it.
- Changing the repository, or taking it away, is a change of settings like any other, by anyone in the room. A different repository through the app needs someone to connect it again. Going back to everyone's own access keeps the room's branch and its commits.
- A [room hosted in the cloud](#hosting-rooms-in-the-cloud) can have a repository only this way.

How it works, who can reach what, and the operator's steps to set it up are in [docs/cloud.md, "Repositories through the Co-op Mode GitHub App"](docs/cloud.md#repositories-through-the-co-op-mode-github-app-protocol-18).

### Looking at the project: the preview

**Preview** in the room's tools runs the project on your computer and shows it beside the conversation. "Open in a tab" gives it a browser tab of its own.

- Your container is brought to the room's latest commit first, so you can preview without having taken a turn.
- A project that is only static files needs nothing: the repository folder is served as it is, starting from `index.html`.
- A project that needs a command to run says so in `.co-op-mode/preview.json`, in the form `{"command": "npm run dev"}`. Claude is told to write that file and keep it current. The command must listen on port 3000 on all interfaces; `PORT=3000` and `HOST=0.0.0.0` are set for it.
- While a preview is running it follows the room: after someone else's turn your copy moves to their commit by itself. During your own turn it serves the files as Claude changes them.
- The frame does not load the project again by itself, so a turn never takes away the page you were looking at or pointing at. When the project has changed since the frame was loaded, **Reload** is marked with a dot, and pressing it loads the project afresh. The frame is also loaded when the preview starts, and when you open the Preview again after closing it.
- What the app cannot stop is the project changing its own page. When your copy moves to a new commit, the files change under the project's command, which keeps running; it is only started again if `.co-op-mode/preview.json` now says to start it another way, or it had stopped. So a dev server that reloads open pages when files change (hot reload) still does, and a command that restarts itself when files change may drop the page's connection for a moment. A failed turn of yours stops the container, so the preview starts again from the beginning and the frame loads with it.
- The address is on `127.0.0.1`, so only your own computer can open it. The exception is an app started with `--lan`, whose page you can open from another device on your network: the preview then shows on that device too. It is passed through by the app to whoever holds a key, and the app gives the key only to its own page. Someone else on the network who finds the port gets nothing. Open the page by the address the terminal prints, and the Preview picks the one that works from where you are.
- In the frame, the project can run scripts, keep its own storage and open windows, but it cannot take over or read the page around it. A project that refuses to be shown in a frame stays blank there; use "Open in a tab".

Everyone previews their own copy. The code is the same for all of you; anything the running project stores, such as scores or accounts, is not shared. Closing the Preview tool only puts it away. The preview stops when you press Stop, leave the room or quit the app.

**Pointing at something.** "Make this bigger" is easier to say by showing which thing. Press **Point at…** on the Preview, then click anything in the running project. It is outlined as you move over it, and the click picks it and does nothing else: no button is pressed and no link is followed. What you picked appears above the message box, and goes to Claude with your next message. Esc, or the same button, calls it off.

- Claude is told which element it was, a selector that finds it, what it says, where it was on the screen and the start of its HTML. For a canvas it is also told where in the canvas you clicked, in the canvas's own coordinates, which is what a game drawn on a canvas needs.
- Up to three things can go with one message. Pointing with nothing typed is a message too.
- Everyone in the room sees what a message pointed at, as a line under it.
- It works by showing the preview through a door on your own computer, which adds one line to each page of HTML the project serves. The line loads a small script that waits to be asked. The files in the repository are not changed, and nothing leaves your computer until you send the message.
- What the script reports is the project's own text, so it is cut short, shown as text, and given to Claude marked as the project's content and not as your words.
- A page the project did not serve itself, or one whose own rules forbid extra scripts, cannot be pointed at, and the Preview says so.
- A turn that changes the files does not load the frame again, so you can point at the page you were on. After **Reload** the project starts again at its first page.

**Sizes.** The strip along the bottom of the Preview sets the size the project's page is laid out at, so a phone or tablet layout can be checked without resizing the window: **Fit** (the panel as it is, and where it starts), **Phone** (390 × 844), **Tablet** (820 × 1180) and **Desktop** (1280 × 800). **Turn** puts a phone or a tablet on its side.

- At a preset the page really is that size: its own CSS, media queries included, sees 390 or 1280 pixels. When the panel is smaller the frame is drawn scaled down, and the strip says at what scale ("47% of 1280 × 800"). When the panel is larger it sits in the middle at its own size.
- Changing the size does not load the project again. Whatever you had typed, opened or scrolled to stays as it was, and pointing works the same at any size.
- Each browser remembers the size last picked. On a small screen, where the tools take turns with the conversation, the preview always fits the screen and there are no sizes to pick: the screen is the device.

**A picture of the preview.** **Attach a picture of this**, in the same strip, or `/picture`, adds a picture of the page as it is shown to your message, as an attached PNG with the time, the size and the page in its name, such as `preview-1432-phone-390x844-shop.html.png`. Like any attached picture it goes to Claude and the room when you send the message, and can be taken off before then. With the conversation folded away, its strip is marked and the picture is waiting above the message box when you open it.

- The page cannot photograph the preview from outside, because the project is another site as far as the browser is concerned. So the app's own script in the project's page (the one pointing uses) copies the page into a picture when asked: the visible part, at the size the page is laid out at, with what was typed into it and where it was scrolled. The copy is drawn by the browser itself from the page's own stylesheets, fonts, pictures and canvases.
- What it can show: the page's text, colours, layout and fonts; pictures, backgrounds and fonts the project serves itself, and those from other sites that allow it; what is drawn on a canvas; what is in form fields, ticked or picked; where the page and its own scrolling boxes were scrolled to; animations as they were at that moment.
- What it cannot show: a picture, canvas or video the page is not allowed to read (from another site that does not allow it), and frames inside the page. These are covered with stripes saying "not in the picture", the file's name ends in `-with-gaps`, and the Preview says what was left out. A part that stays in place while the page scrolls (sticky), a dialog or pop-up shown on top of the page and the inside of web components are drawn as they sit in the page, and the Preview says so. Scroll bars are drawn at their start, and what is under the mouse or has the keyboard is not marked, since the mouse is on the button.
- When the picture would not look like the page, there is none, and the Preview says why: a page styled by a stylesheet from another site that does not allow it to be read, a page whose own content security policy forbids it, a page the project did not serve itself or that is not HTML, or a browser that does not let a page copy itself (Safari may not).
- The picture is checked before it is attached: it has to be a PNG of at most 5 MB and 4000 pixels on a side that the browser can read. Only the answer to the question the page asked is taken, once; anything else the project's page sends is ignored. The project's page is still the project's: a page that wanted to could answer with a different picture of itself.
- It is a picture of your own copy, on your computer, at the moment you pressed the button. It leaves your computer only when you send the message.

### Seeing what a turn changed

**Changes** lists the room's commits, newest first, each with who asked for it. The newest is open to its files, with the lines added and removed in each; click a file for its diff, or another commit to open it.

- The diff is read by git on your own computer, from its copy of the room's repository. If that copy does not have the commit yet, as when you have not taken a turn since, it is fetched first with your own git sign-in. No container is started for it, so it works without Docker running.
- Only commits the room itself made can be opened this way.
- A file that is not text, or a diff longer than 2,000 lines, is listed with its sizes but not shown; the first 600 lines of a long diff are drawn. For a repository on GitHub there is a link to the full commit.

For a repository on GitHub, **Open a pull request** in Changes (or `/pr`) takes you to GitHub's page for opening one from the room's branch into the branch the room started from. It appears once the room has made its first commit. Nothing is opened for you: you write the title and press the button on GitHub yourself.

### Changing the files yourself

Claude is not the only one who can change the room's files. You can too, with your own editor, in your own copy of the repository:

```
git fetch origin co-op-mode/k7m2-x9qd
git switch co-op-mode/k7m2-x9qd
# change files, then commit
git push origin co-op-mode/k7m2-x9qd
```

Then press **Bring in my commits** in Changes, or type `/bring`. The branch's name is shown in Changes, with these steps under "Changing the files yourself".

- Bringing them in takes a turn, so it cannot cross with Claude changing the files, but Claude is not called and nothing is spent. It needs git on your computer and not Docker.
- The room moves to your commits. Everyone's container, and any preview that is running, follows. In the conversation it shows as your own changes, and in Changes as a commit with its diff like any other.
- Claude is told what you changed, by commit and by file, along with the next message to it.
- Your commits have to sit on top of the room's latest commit. If they do not, nothing is brought in and you are told so: pull the room's branch, put your commits on top, and push again. That is also where conflicts are settled, in git, by you.
- Push and bring them in between turns. If Claude finishes a turn before you have brought them in, its commit replaces yours on the branch and the reply says so. They are still in your own copy: pull, put them on top, push, and bring them in.
- In a room that has not changed anything yet, there is no branch of that name. Start it yourself from the branch the room starts from, push it, and bring it in.

### Catching up with the branch the room started from

A room's branch starts from one branch of the repository, usually `main`, and `main` moves on without it: a pull request from the room is merged, or someone pushes from somewhere else. **Catch up with main** in Changes (or `/catchup`) brings those commits into the room's branch as a merge. The button names the branch the room started from.

- **Merge it** has git on your computer do the merge and push it. It takes a turn, like bringing in your own commits, so it cannot cross with Claude changing the files. Claude is not called and nothing is spent. It needs Docker running, because the merge is made in the room's container.
- If the two sides changed the same lines, nothing is changed and you are told which files. **Have Claude merge it** then runs a turn on your account: Claude is given the branch's newest commits and asked to merge them and work the conflicts out.
- In the conversation it shows as the room's branch caught up by you, with the commits that came in. Claude is told with the next message to it. Everyone's container follows, as after any turn.
- If the branch has nothing the room lacks, you are told that and nothing happens.
- Nothing is ever pushed to `main` itself. Merging the room's work there is still yours to do, with a pull request.

Catch up after a pull request from the room has been merged, before the room carries on. The room's next pull request then holds only what is new, whichever way the first one was merged.

Two people who want to build different things at the same time can each start a room on the same repository. Each room has its own branch, its own conversation and its own turns, so neither waits for the other. Each opens its own pull request, and each catches up after the other's is merged. One running copy of the app is in one room at a time.

### Running your own commands: the terminal

**Terminal** runs a command in your own container, in the project folder, the same way Claude's commands run: `npm test`, `git log`, `ls`. What it prints appears as it arrives. Nobody else sees it and no turn is spent.

- One command runs at a time. **Stop** ends it and whatever it started. A command is also stopped after 30 minutes, or once it has printed 2 MB.
- There is no keyboard input to a running command and no screen for it to draw on, so editors and programs that ask questions do not work. Give answers as options instead (`npm init -y`).
- The files are your container's copy. If the container had to be started, or the room has moved on since, it is brought to the room's latest commit first. During your own turn you see the files as Claude is changing them.
- Files you change from the terminal are not kept: the next turn starts from the room's last commit. The exception is your own turn, where anything changed while it runs is committed with it.
- **Preview log** shows the end of what the previewed project has printed, which is where to look when the preview shows an error.
- The up and down arrows bring back earlier commands.

### Letting Claude test the project: a browser in the container

Tick "Give Claude a browser for testing the project" when starting the room. The room then uses Microsoft's Playwright image, which has Chromium in it: a download of about 2 GB, once on each person's computer.

Claude can then open the running project, click and type in it, read what a page shows, and take screenshots. It looks at the screenshots itself and shows the room the ones worth seeing. It works by writing short test scripts, which can be committed and kept as the project's tests. Ask for it in words: "start a battle and check the health bars go down".

The browser is empty. It holds nobody's logins, it can reach the project in the container and the public internet, and it cannot reach your local network. There is no live view of it; people use the preview.

### What the container can and cannot reach

- It cannot see your files. It has one folder, a Docker volume holding the room's checkout.
- It never holds your Claude login or your git login. Claude Code and the git that talks to the repository both run outside it; commits pass in and out as bundle files.
- It can reach the internet, because installing dependencies needs that. The app adds firewall rules so that it cannot reach private addresses: your home or office network and your computer's own services. If the rules cannot be added, the container is stopped and the turn fails. `--allow-local-network` turns the block off. The rules being installed is tested; that they stop every route on every Docker setup is not, so treat the block as a precaution.
- Code from the repository runs in it, including whatever earlier turns from other people put there. That is the reason for the container. Do not put secrets into it that you would not give the room.

A web page or a file in the repository can contain text written to manipulate Claude. In a room with a repository, the most that could do is run commands in the container, change the room's branch, and send out what the container holds. Keep that in mind before pointing a room at a repository with anything sensitive in it.

Claude has two more tools in these rooms. It can look at a picture that is in the container, such as a screenshot or a chart it has just made. And it can hand a file to the room: pictures are displayed with its reply and other files can be saved, up to 10 MB a file and 10 files a turn. That is for things worth seeing or keeping that do not belong in the repository.

The image must contain `bash`, the usual core utilities and `git`. Containers are stopped when the app exits and keep their files for next time. `node dist/co-op-mode.cjs clean` removes them and frees the disk space; rooms carry on from their last commit afterwards.

## Who pays, and what the relay can do

- The relay serves the page a watch link opens, and sends people watching what it sends the people in the room. It does this only for a room where someone made a watch link, and stops the moment the link is cancelled.
- The relay hands out the app. Whoever runs a relay decides what code the people who install or update from it run, on their own computers and under their own Claude logins, so install only from a relay run by someone you would take the file from by hand. The app never takes a new build without being asked. The one exception is a host started with `co-op-mode host`, which has nobody at it to ask and would otherwise be left behind by its relay.
- The relay never calls a model and never sees a login, token or API key. It stores the room's messages, attached files and session file and passes them between members. For a room with a repository it also stores the repository's address and the ID of the latest commit, and none of the files.
- Each client starts the unmodified `claude` program that its owner installed, or in a room on OpenAI the unmodified `codex` program. Whatever that program is signed in with, subscription or API key, is what the turn is charged to. The app reads only whether the program reports being signed in, and the name of the way it is signed in.
- In a room with a host, every turn runs on the host and is charged to the host's API key. A computer signed in with a plan cannot be a host.
- In a room hosted in the cloud, every turn is charged to the key of whoever runs the relay, through its cloud service. The relay still never sees that key: the cloud service holds it, and the room's machine reaches the model through the cloud service with a token that is good for that room alone.
- A long conversation costs more to continue, and the cost lands on whoever sends next, because their account re-reads all of it. Compacting the conversation brings that back down. The tab, one of the room's tools, shows the conversation's size and each person's share.

Check Anthropic's current terms before you distribute this to other people. Their rules on third-party tools and subscription logins have changed several times.

## What the others in a room can see

- Your name, your messages, the files you attach, and Claude's replies to them.
- A message of yours from the moment you send it, while it waits its turn, not only once it runs. Withdrawing it takes it out of the line, but the others may already have read it. Editing it changes the words everyone reads from then on, and marks it "edited", but the others may already have read the words it had before. Anyone in the room can move it up or down the line and give it a +1.
- That you are writing to Claude or in the room chat, while you type, unless you switch that off in Settings. Never what you are writing until you send it.
- That you are taking part from a browser, marked among the people at the top.
- What Claude searched for and which pages it read during your turns, and what it took from them.
- The visuals Claude draws and, in a room with a repository, the files it shares.
- What you pointed at in the preview, when a message of yours was sent with it.
- In a room with a repository: the commands Claude ran and the files it read or changed during your turns, with their output, and the commits themselves. The commits carry the name you gave the room, and the push is made by your git account.
- In the shared session file: your operating system and version, and which model answered. In a room on OpenAI: the version of Codex you run, and which model answered.

What stays on your computer:

- Your Claude login, and your Codex sign-in.
- Your personal Claude Code setup: your `CLAUDE.md`, hooks, plugins, skills and MCP servers. Turns run in Claude Code's safe mode, or, in a room with a repository, with no settings files loaded, so none of it enters the shared session.
- In a room on OpenAI, your personal Codex setup: see [Rooms on OpenAI](#rooms-on-openai) for what Codex runs without, and for your `AGENTS.md`.
- Your folder paths. The path of the room's working folder is replaced with a placeholder before the session is uploaded, and so is the temporary folder Claude Code copies an attached picture to.
- Your files. What people write is handed to Claude Code as written: a slash at its start is not a command, and an `@path` in it is not read from the disk of the computer running the turn. That matters most in a room with a host, where other people's words run on the host's computer.

A room's code is what protects it, so share it the way you would share a password. Anyone with the code and the relay's address can come in, read the whole conversation and add to it. The relay limits how many wrong codes one network address may try; see [Wrong guesses](#wrong-guesses-and-proxies-in-front-of-the-relay). If it reaches the wrong person, the owner can remove them and change the code. The room's id, which is in the name of its branch in a repository, does not let anyone in who does not already have a seat. In a room made before the two were separate, the code is the id until the owner changes it, and Settings says so.

Who owns the room, and when each person was last connected, is kept by the relay and shown to everyone in the room and to anyone watching.

What someone with the room's watch link can see, if the room has one:

- Everything in the first five points above except the files Claude shares and the files people attach that are not pictures: names, messages, including those still waiting their turn, replies as they are written, what Claude searched for and ran, the room chat, the task list, pictures and visuals. Also the room's settings, which include the repository's address. A watcher sees the waiting line, its +1s and which messages were edited, and cannot change any of it. A watcher is never told that someone is writing.
- Not the room's code or id, the session file, the files in the repository, the terminal or the preview. When the code changes, a watcher reads only that it changed.
- A watch link lets someone read and never write. In a room made before codes and ids were separate whose code has not been changed, the branch's name still gives the code away to anyone who can see the repository. Change the code to close that.

## Limits in this version

- Steering has not yet been tried with the real Claude Code: only with canned replies and with a stand-in that behaves as Claude Code's documentation says it does. Until it has, treat Send as steer as a trial.
- Host mode has run only with canned replies and with a stand-in for Claude Code. It has not yet run on a real API key, and how a Console sign-in is reported was read from Claude Code's own text, not seen.
- Rooms on OpenAI have run with a stand-in for Codex, and the real Codex 0.174.0 has run only against a stand-in for OpenAI's API on the same computer. Neither has run with a real OpenAI account, on a plan or a key, nor on Windows. How a ChatGPT plan is reported was read from Codex's source, not seen.
- In a room on OpenAI, the dollars are the app's own estimate from a price list kept in the app (see [docs/openai.md](docs/openai.md)), not a figure from OpenAI.
- The page for taking part from a browser has been tried in Chrome on a computer, at a computer's width and a phone's, and not yet on a real phone, or in Safari or Firefox. In a room on OpenAI it has run only with a host on the stand-in for Codex, and in a room in the cloud only with the stand-ins for Boat's machines and the model API.
- A host is given other people's pictures at full size. A person's own app sends Claude a smaller copy of a large one.
- A room that stops using a host carries on, but a host started with `co-op-mode host` does not offer again until it is started again.

- Outside a room with a repository there is no code execution, and Claude sees only the pictures, PDFs and text files people attach. No room has connectors.
- Outside a room with a repository Claude cannot hand files back. It can write text and draw visuals.
- A visual cannot load anything from the network, so no charting libraries, web fonts or linked pictures.
- Word, Excel and other office files are not read directly. Attach a PDF or a CSV instead, or use a room with a repository.
- One repository per room at a time, and one branch per room in each repository. The branch a room started from in a repository cannot be changed once the room has made a commit there.
- Changing the repository or the container image throws away each person's container for the room, with whatever in it was not committed. People change files in their own copies and bring their commits in; nobody but Claude edits inside the containers in a way that is kept.
- A commit pushed to the room's branch and not brought in is replaced by the next turn that changes files, and the reply says so.
- Everyone needs a Claude Code new enough to have `--tools` and `--safe-mode`, `--input-format` for pictures and PDFs, and `--mcp-config` and `--setting-sources` for rooms with a repository. The app checks and says so.
- Everyone in a room, and the relay, must run a version of this app that speaks the same protocol. An older app is told to update when it connects.
- Everyone's account must be allowed to use the room's model. If someone's is not, their turns fail with Claude Code's own error and the room carries on.
- The room's model and effort are applied by each person's app. The relay cannot verify it, but every reply shows which model answered.
- Anyone in a room can change its settings. The owner only decides who can come in; the model, effort, web access, helpers and repository cannot be locked. That includes turning subagents and workflows on, which makes everyone's turns cost more.
- Subagents and workflows are Claude Code's own, and how they behave belongs to Claude Code: the app passes the room's limits on and cannot enforce every one of them itself. What it does enforce is which tools exist, and that a turn ends when its time is up.
- Token counts on the tab may leave out some of what helpers used. The cost estimate is Claude Code's own running total for the session.
- The steps and helpers shown while a turn runs are read from what Claude Code prints. A step whose answer it does not print is taken to be over when Claude starts on its next message. Thinking is shown as the absence of anything else, since Claude Code does not print it as it happens. A helper that never says it has finished is closed when the reply is saved.
- A long turn lists its last 40 steps and counts the rest; a helper keeps the names of its last 8 steps and the first 2,000 characters of its report.
- Mixed Claude Code versions in one room should work, but the session file format belongs to Claude Code and can change between versions. The replay fallback covers the case where it does.
- The app still needs Node.js on each computer, and it runs in a terminal window that stays open.
- A watch link is all or nothing: whoever has it reads the whole room, from the beginning. There is no list of who is watching, only a count.
- Notifications come from the page, so they need the page open in a browser tab. Nothing reaches a phone unless that phone has the watch link open.
- Catching up merges the branch the room started from and no other. A room cannot be moved onto a different starting branch.
- No accounts, no message editing, no room deletion.
- At most 20 messages can wait their turn in a room, one per person. Everyone in the room and everyone watching is sent the whole line each time it changes, and the limit keeps that to about 2 MB of ordinary text at most, and under the relay's 32 MB limit for one message even in the worst case. A waiting message can be moved one place at a time, with buttons; there is no dragging.
- Someone who has a seat, was away when the code changed, and then types the new code gets a second seat: their app only knows the code it last heard. Coming back from the list on the start page finds the old seat.
- A code is 12 characters from 31, about 59 bits. A room made before codes were this long keeps its 8-character one, about 40 bits, until its owner changes it. The relay lets one address try 10 wrong ones in 10 minutes. That limit does not stop someone with a great many addresses, which is why the code is long: at a million guesses a second, finding any one room on a relay holding 2,000 would take about twelve years. An IPv6 address counts by its first half, the part one household is usually given. A relay behind a proxy needs `CO_OP_MODE_TRUST_PROXY` set for the limit to count each visitor apart.
- The relay's password is one password for everyone who makes rooms there. There are no accounts, and changing it means telling everyone the new one.
- Hosting rooms in the cloud has run only against a fake of Boat's API and a fake model API, never against Boat or a real key. Boat's pages leave a few things open, listed in `docs/cloud.md` under "Not known yet".
- A room in the cloud can have a shared repository only on GitHub, through the GitHub App, and only where the operator has set the app up; elsewhere it only talks. Through the app, everyone in the room can fetch the whole repository, every branch.
- Repositories through the GitHub App have run only against a stand-in for GitHub, never against GitHub itself. `docs/cloud.md` lists what was not tried, under "Not known yet".
- The tab shows Claude Code's own cost figure for each reply. The cloud service enforces its limits by its own count, from the model API's usage figures, which its status page shows; the two can differ.
- A cloud room's daily limit is the operator's, for every room, and cannot be changed per room yet.

## Layout

```
src/protocol.ts            messages between client and relay
src/roomState.ts           a client-side copy of a room, shared by the client and the UI; what chat and which changes Claude is given
src/progress.ts            what a running turn is doing: its steps and helpers, kept the same way by the relay and by each app
src/tasks.ts               the task list as Claude reads it and changes it
src/relay/room.ts          one room: members, event log, turn lock and queue, transcript
src/relay/server.ts        WebSocket transport and saving rooms to disk
src/relay/handout.ts       what the relay answers a browser: the app itself, the install scripts, the invitation page, the watching page, the page for taking part from a browser
src/relay/guesses.ts       the limit on wrong room codes, watch links and passwords, by network address
src/relay/address.ts       which address a request came from, directly or through proxies the relay was told about
src/watch/                 the page a watch link opens: one column, read-only, built for a phone
src/web/                   taking part from a browser: the room's own page, with a seat that runs in the browser and talks to the relay itself
src/fileKind.ts            what an attached file is, read from its bytes, the same way in the app and in a browser
src/visualPage.ts          one of Claude's visuals as a sealed page, served the same way by the app and by the relay
src/install.ts             "co-op-mode install": the app's place on disk, the remembered relay, the shortcut
src/move.ts                moving an install from before the rename to the new folder, with nothing lost
src/compat.ts              the names from before the rename that are still needed, each with its reason
src/env.ts                 settings from the environment, read under their new name or their old one
src/build.ts               which build this is, so that two builds can be told apart
src/client/update.ts       asking the relay for its build, and replacing the app with it when the person says so
src/client/session.ts      one seat in one room; runs this person's turns
src/client/app.ts          local web server that connects the browser UI to the session
src/client/previewFront.ts the door the preview is shown through, and the script that says what was clicked in it
src/pointed.ts             what was pointed at: checked and cut to size, and how Claude is told
src/client/attachments.ts  what an attached file is, and how it is put in front of Claude
src/client/runners/        the runner interface, the Claude Code runner, a simulated runner
src/client/runners/codex.ts        the Codex runner, for rooms on OpenAI, and Codex's sign-in for hosting
src/client/runners/codexRollout.ts moving a Codex session between computers, and what a turn used and cost
src/client/runners/providers.ts    one runner for each provider, picked by the room's
src/client/workspace/      a room's container, git handoff, preview and commit diffs, and the tool server Claude Code connects to
src/ui/app.ts              the browser UI: the start page, the room, the message box
src/ui/link.ts             what the page talks to: the app on this computer (appLink.ts), or a seat in the browser (src/web/seat.ts)
src/ui/tools.ts            the tools beside the conversation; a new tool is one more entry in this list
src/ui/roomData.ts         what the tools show, read out of the room's events
src/ui/commands.ts         which drafts in the message box are slash commands
src/ui/notify.ts           what is worth calling someone back to the room for, and how they asked to be told
src/ui/talkFold.ts         when the conversation can be folded away, and what brings it back
docs/host-mode.md          the design for a room with a host, and what of it is built
docs/openai.md             what was found out about Codex, with sources, and how rooms on OpenAI use it
docs/cloud.md              the design for rooms hosted in the cloud, what was read to build it, and its costs
src/cloud/service.ts       "co-op-mode cloud": the relay link, the room loop that wakes and puts machines to sleep, the HTTP server
src/cloud/proxy.ts         the model proxy: a room's token in, the operator's key out, spending counted from the API's usage
src/cloud/prices.ts        the model API's published prices, and what one message cost
src/cloud/state.ts         the cloud service's record: rooms, machines, token hashes, spending
src/cloud/provider.ts      what the cloud service needs of a machine provider; boat.ts is Boat's
src/cloud/vmSetup.ts       setting up a room's machine through commands alone, and its systemd service
src/cloud/relayLink.ts     the cloud service's connection to its relay
src/cloud/status.ts        the operator's status page
src/cloud/github.ts        the GitHub App: its JWT, installation tokens for one repository, and a person's sign-in checked
src/cloud/gitProxy.ts      the git proxy: git's smart HTTP for a room's repository, pushes only to the room's branch
src/cloud/signIn.ts        connecting a repository through GitHub: the cloud service's pages, the state and the cookie, the grant
src/passes.ts              the passes and tickets the relay signs and the cloud service checks, with keys from their shared secret
src/client/workspace/gitAccess.ts how git reaches a repository through the app: a pass, or a cloud room's token, one command at a time
src/client/workspace/machine.ts  a room's repository on the machine itself, for a host whose computer is the room's (--machine)
src/client/workspace/roomUser.ts the room's own user on such a machine, which the host reaches only through sudo and one launcher
src/ui/progress.ts         how a running turn's steps, helpers and clocks are drawn, for the room's page and the watch page alike
src/ui/queue.ts            the line of messages waiting their turn, with its buttons, drawn for both pages; queue.css styles it for both
src/ui/steer.ts            words a person adds to their own running turn: when they can, and how they are shown in the reply, on both pages
src/ui/cloud.ts            a room's machine in the cloud, asleep, waking or awake, in the same words on both pages, and the start page's choice of the cloud
src/ui/github.ts           how a room's repository is reached, in the same words on every page, and the strip while one is being connected
test/                      node --test suites, including stand-ins for the claude and codex programs
```

The rest of the client knows a runner only as "run one turn against the room's session and report text as it arrives". In a room with a repository the runner also brings the container to the room's commit before the turn and commits and pushes after it.

## Development

```
npm install
npm test           unit and end-to-end tests; no Claude login needed. The tests for rooms with a repository
                   need Docker and the node:22-bookworm image (or another, named in MP_TEST_IMAGE);
                   without them they are skipped
npm run typecheck
npm run build
```

GitHub Actions runs the same steps on every push and pull request (`.github/workflows/ci.yml`): on Linux and Windows with Node 22 and 24, without Docker, and once more on Linux with Docker and `node:22-bookworm` for the repository tests. It also starts the built file as a relay on Node 18 and 20. Pushing a tag that starts with `v` builds `dist/co-op-mode.cjs` and publishes it, with a `SHA256SUMS` file, as a GitHub release (`.github/workflows/release.yml`).

## The logo

The logo and the name, for light and dark grounds, are in `brand/`; [brand/README.md](brand/README.md) says which file is for what.

## Contributing and security

To fix or add something, see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, do not open a public issue: see [SECURITY.md](SECURITY.md).

## Licence

Co-op Mode is free software under the MIT licence. The full text is in `LICENSE`.

You may use it, copy it, change it and share it, also as part of something you sell, as long as the copyright line and the licence go with it. It comes with no warranty.

Copyright (c) 2026 the Co-op Mode authors.

The built app has a few small packages inside it, each under its own licence: they are listed, with their licence texts, in `THIRD-PARTY-NOTICES.md`. The website's font has its own licence, in `docs/fonts/OFL.txt`.
