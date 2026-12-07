# Security

## Reporting a problem

Report it privately: on the repository's **Security** tab, press **Report a vulnerability** (GitHub's private vulnerability reporting). If that button is not there, open an issue that says only that you have a security report and asks for a private way to send it. Put no details in the issue.

Please send what you found, how to reproduce it, which commit you tested, and what an attacker could do with it.

This is a project kept up in spare time. Reports are read and answered as time allows. There is no bounty. You will be credited if you want to be.

Only the latest commit on `main` is supported. There are no releases yet.

## What the design protects, and what it does not

This section is here so that you can tell a bug from a known limit. The README says more under "Who pays, and what the relay can do", "What the others in a room can see", "Who can come in" and "Limits in this version".

### Whoever runs a relay

- Sees everything said in its rooms and every file sent there: messages, replies, room chat, attached files and the room's Claude Code session file. For a room with a repository it stores the repository's address and the latest commit's ID, not the files.
- Never sees anyone's Claude sign-in, token or API key, and never calls a model.
- Decides what code runs on the computers of people who install or update the app from it, under their own Claude sign-in. Joining a room on someone's relay means trusting that relay's operator with code that runs on your computer.
- Serves the page that someone taking part from a browser uses, afresh each time it is opened, so it also decides what that page does with the keys it keeps (below).

What the app checks before it runs an update (`src/client/update.ts`):

- It asks only its own relay, and offers a build only if its commit differs from the app's own and it was made later.
- Nothing is downloaded until the person presses **Update and restart**. A host started with `co-op-mode host` is the exception: it takes newer builds by itself, between turns.
- The download must have the size and SHA-256 checksum that the same relay announced, and must start as a Node script. Otherwise it is not installed.
- **Updates are not signed.** The checksum comes from the relay that serves the file, so it catches a broken download, not a relay that hands out different code. The install line on the relay's page runs whatever the relay serves, with no check at all. A relay reached over plain `ws://`, such as one started with `--lan`, hands the app out over plain HTTP.

### The cloud service, for rooms hosted in the cloud

Run by whoever runs the relay, when they choose to (`co-op-mode cloud`, see `docs/cloud.md`). It gives each room hosted in the cloud a VM of its own at Boat, and pays for the room's turns with the operator's API key.

- **It holds:** the operator's Anthropic API key and Boat API key (read from the environment once, then removed from it), the status page's password, the secret it shares with the relay, each cloud room's id and the key to its Cloud seat, the hashes of the rooms' tokens, spending, and the VMs' ids. Never a room's code. Its record is a file only its own account can read.
- **The relay holds:** the shared secret, and the key to a room's Cloud seat only until the cloud service has said it wrote it down. Never a model key or a room token. The relay never connects to the cloud service; the cloud service connects to it, with the secret. A wrong secret counts as a wrong guess.
- **A room's VM holds:** the room's token for the model proxy, the key to the room's Cloud seat, the conversation and the files attached to it, as its host downloads them. Never the operator's keys: the VM is made with none of the Boat account's secrets, and Claude Code in it reaches the model through the cloud service's proxy, which puts the real key on each request.
- **Two users in each VM.** The app runs as `coop-host`, which alone can read the room's seat, the host's environment file and the app's data folder. Claude Code and every command it runs, which other people in the room asked for and which web pages can steer, run as `coop-room`: no sudo, no password, no group but its own, and `no_new_privs` on everything it runs, so neither sudo nor any set-user-ID program gives it more. The host's one use of sudo is to start a program as `coop-room` through one launcher, which starts it with nothing of the host's environment. The host reads and writes the room's files (session files, files Claude shares, the repository's bundles) only as `coop-room`, so a link the room puts in their place reaches nothing more. The setup checks all this on the VM itself, through the host's own way in, before it starts the host, and stops if it does not hold. `docs/cloud.md` has the table of who can reach what.
- **What a room's commands can still reach:** the room's token, which Claude Code needs in its own environment and so cannot be hidden from what it runs; the room's conversation and files; and what any program on the VM sees, such as the list of processes and their command lines, which hold no secret. Assume those can leak.
- **A leaked room token** reaches only the model API, only through the proxy, only for its own room, and only up to that room's limit in any 24 hours and the service's monthly limit. It opens no other path on the cloud service, not the status page, and not the relay. A room gets a new token each time its VM is made, and its token stops working at once when the room stops being hosted in the cloud or is removed. Revoking one by hand from the status page is not built.
- **A leaked Cloud seat key** would let someone outside connect to the relay as that room's host: read its messages and post replies as if from Claude. It is kept from the room's own commands for that reason. Ending the room's cloud hosting removes the seat for good.
- **The status page** needs its own password (HTTP Basic, compared by hash), counts wrong ones like the relay counts wrong guesses, runs no script, has a content security policy that allows only its own stylesheet, and shows no codes, keys, tokens or seat keys.
- **The VMs** accept no connections from outside (Boat's inbound `boat-only`); the host in each connects out to the relay and the proxy. Boat's own `user` keeps its passwordless sudo, for the cloud service's commands through Boat's API; nothing in the room runs as it, and the setup locks its password if it is empty, so that `su` cannot reach it.
- **A repository in the cloud only through the GitHub App.** A room's VM holds nobody's git sign-in, by design. Where the cloud service has the operator's GitHub App, a room in the cloud can have a repository on GitHub through it (below), and its VM fetches and pushes through the git proxy with its room token. The relay refuses any other repository to a room in the cloud, when it is made and in any later change; where the cloud service has no app, it refuses every repository.

### The GitHub App, its git proxy, passes and grants

When the operator gives the cloud service its GitHub App (`docs/cloud.md`, "Repositories through the Co-op Mode GitHub App"), a room's repository on GitHub can be reached through the app instead of with each person's own access.

- **What the cloud service holds:** the app's private key and client secret, read from the environment (or the key from a file) once at start and removed from its environment; installation tokens, in memory only, each made for one repository and one permission (contents read to fetch, contents write to push) and used for at most 40 minutes; a person's user token, in memory only, for the checks of one sign-in, then dropped, never written (it also runs out by itself); and the grants, in its record: room, repository, installation id, GitHub account, member, when. No token is ever logged or written to disk.
- **What the relay holds:** no GitHub credential of any kind. It signs passes and tickets with keys it works out from the secret it already shares with the cloud service, one key for each, and keeps neither. It records on the room's settings that the repository goes through the app and the GitHub account that connected it, which everyone in the room, and anyone watching, can read.
- **What people's computers hold:** a pass, in the app's memory, given to git in one command's own environment through a credential helper written into that one command's options, with every credential helper of the person's own set aside for the command, so that git neither asks them nor offers them the pass. It is never written into anyone's git settings or on a command line. The app uses only an address of the proxy's own shape for its room and repository, so a relay cannot point someone's git at anything else with it.
- **What a room's VM holds:** its room token, as before, which now also opens the git proxy for its own room's repository. The host's git asks the launcher for it, as the room's user, one command at a time, for the cloud service's own address only; it is in no file but `room.env` and in none of the host's environments. No GitHub token reaches the VM.
- **A pass** names one room and one member and when it runs out, ten minutes after it was made, and is signed by the relay. The cloud service checks the signature and the time, and nothing else: no list of members. **A removed member** gets no new pass, and the one they hold works until it runs out, ten minutes at most. A pass does nothing on its own without the git proxy's address, and nothing for any other room or repository.
- **What a member can do with a pass**, or a room's own commands in the cloud with the room's token: fetch the whole repository, every branch and tag, and push any commit to the room's own branch, a forced update included, which they can do anyway as members of the room (each of their turns ends with such a push). A force can make the commit the room's record names unreachable on GitHub until someone pushes it back, and the room's log says whose turns made what. They cannot push to any other branch or tag, delete the room's branch, reach another repository, or reach anything on GitHub but git for that repository: the proxy reads every push's ref updates before anything reaches GitHub, refuses the whole push if any is not the room's branch or deletes it, and asks GitHub for tokens that reach that one repository only.
- **Connecting a repository is a grant**, and only someone who can push to it can make one. Installing the app on a repository says only that the app may reach it; the cloud service also asks GitHub, with the person's own sign-in, whether they can push, and refuses anyone who cannot. Anyone in the room may start it (anyone may change a room's settings), and the room's log and Settings name the GitHub account that did. Connecting shares the whole repository, read, with everyone in the room, and its branch, written: only connect a repository through the app for people you would give that.
- **The sign-in** starts from a ticket the relay signed for one member, one room and one repository, good for ten minutes and once, and goes on only by a form on the cloud service's page, which says what connecting means, so that a link someone else sent connects nothing by being opened. It can be finished only in the browser that began it: a random cookie, `HttpOnly` and `SameSite=Lax`, must match the state GitHub sends back, so someone who gets a person to open GitHub's sign-in with a state of their own gets nothing. A wrong ticket, state or cookie counts as a wrong guess. The installation id GitHub sends back is not trusted: the service asks GitHub itself. The pages run no script, allow only their own stylesheet, send forms only to the service and on to GitHub, and cannot be framed.
- **A leaked private key** would let someone act as the app on every repository it is installed on, for every room on the relay and beyond: it is the most valuable secret the service holds. Keep it in a secret file on the cloud service and nowhere else. A leaked client secret, with a code, would let someone sign people in as the app; the cloud service checks every sign-in's state and cookie, but the secret should be replaced on GitHub at once all the same.
- **Removing the app's access**: uninstalling the app on GitHub, or taking the repository off its installation, stops every room that reaches the repository through it at once. Taking the repository away in a room's Settings, or ending the room, drops the room's grant at the cloud service.

### Codes, links and passwords

- **A room's code**, with the relay's address, lets anyone come in, read the whole conversation from the beginning and add to it. The owner can remove a person and change the code. A room's id lets in only someone who already has a seat there.
- **A watch link** lets anyone read the room as it happens, from the beginning: messages, including those still waiting their turn and the +1s on them, replies, what Claude searched for and ran, the room chat, the task list, pictures, visuals and the room's settings, including the repository's address. Not the code, the id, the session file, the files Claude shares, attached files that are not pictures, the repository's files, the terminal or the preview. It cannot write. Cancelling it turns every watcher away for good.
- **The relay's password** lets someone make rooms on that relay. It does not let anyone into a room. The relay keeps only a hash of it. On a relay with a cloud service, it is also what lets someone make a room hosted in the cloud, which the operator pays for.
- **The cloud secret** (`CO_OP_MODE_CLOUD_SECRET`) lets a program act as the relay's cloud service: it is told every cloud room's id and live state, and the keys to new Cloud seats. Where the cloud service has the GitHub App, the keys that sign passes and tickets are made from it too, so with it anyone could make a pass for any room whose repository goes through the app. Keep it as you would the operator's keys.
- **The chat page link that `--lan` prints** lets anyone who has it send messages that run on your Claude Code.
- **The app's settings file**, `config.json` in its folder, holds this computer's key to each room it has a seat in, and a relay's password if one was saved, as plain text. It is written so that only your own account can read it. Any program running as you can read it too.

### Taking part from a browser

The relay serves a page, `/room`, that is a seat in a room for someone with nothing installed. It never runs a turn and never hosts: the relay grants it no turn, and refuses it as a host.

What it keeps, and where:

- **The key to each seat**, 24 random bytes, in the browser's own storage (`localStorage`) for the relay's address, under `co-op-mode.seats`, with the name last given and, for each room, its id, its code as last heard, the other people's names, its model and its repository's address, as plain text. Anyone who can use that browser profile can read it, and so could any script running on the relay's address. That is why the page runs only the relay's own script, by address, under the policy below. A browser that keeps nothing, as some private windows do, keeps no key: the page says so, and coming back is joining as someone new. Clearing the browser's data for the relay loses the seat in the same way.
- The key is sent to the relay in the first message on each connection, as the app sends its own, and nowhere else. It is never in an address. The room's code is after the `#` in the page's address, which the browser keeps to itself, as for invitation links.
- **The relay's password** is never kept. It goes with the one message that makes a room, and is asked for again the next time.
- **Whether a room can be hosted in the cloud.** The start page asks the relay's `/app/version`, as the app does, whether making a room needs the password and whether a room can be hosted in the cloud now. The answer is `true` or `false` and nothing more: no rooms, machines, limits or spending. It also says whether a room's repository can go through the GitHub App, with the app's install link, and nothing more of the app.
- **Connecting a repository through the GitHub App** from a browser opens a window of its own for the cloud service's page and GitHub's sign-in. The page asks the relay for the address over its own connection; the window is opened first, with no way back to the page (`opener` is cleared), and then sent there. Nothing of the sign-in comes back to the page: the room's settings change, as for everyone. Anyone can ask it, as anyone could before; the page shows it only in New room, which asks for the password, and making a cloud room needs the password, as from the app.
- **Files** in the room come over the page's connection, as the watch page's pictures do, and are shown from the browser's memory (`blob:` addresses). Only a file whose bytes are a PNG, JPEG, GIF or WebP picture is given a picture's type; anything else is given a type that can only be saved, never opened as part of the page. Nothing is written to disk unless the person saves it.
- **Visuals** are served by the relay at `/room-visual/<key>/…`, sealed as for the app and the watch page. The key is made from the hash of the seat's key and cannot be turned back into it; it opens visuals of that room and nothing else, and stops working when the seat is removed. A wrong one counts as a wrong guess.

How the page is protected:

- Its policy allows scripts and styles from the relay's own address only, no inline script or style, no `eval`; pictures only from the page's own memory and the tab's icon; connections only to the relay; frames only for visuals; no forms sent anywhere; and it cannot be put in a frame. It loads nothing from any other site.
- Everything that came from another person or from Claude is drawn by the same code as in the app's page: escaped as text, or, for Claude's visuals, in sealed frames.
- The relay takes a WebSocket from a page in a browser only when the site the browser names is the relay's own address, as the `Host` header, or a proxy's `X-Forwarded-Host`, says. A page on another site is turned away, so that it cannot make its visitors' browsers guess room codes from their own addresses. The app and a host name no site, and are not affected. The invitation page asks the relay whether a room has a host, whether it runs on OpenAI, and whether its host is its machine in the cloud (`peeked.cloud`, nothing more of the cloud: not whether it is asleep, beyond the host being away, nor its limit or spending), over that same connection; asking with a code that opens nothing counts as a wrong guess. The answer says nothing more, and only to someone with the code, who could join and read the room's settings.

### What Claude can reach on your computer during a turn

- Turns run in Claude Code's safe mode, or, in a room with a repository, with no settings files loaded, so your `CLAUDE.md`, hooks, plugins, skills and MCP servers are not used.
- In a room without a repository there is no code execution. Claude sees only the pictures, PDFs and text files people attach, and, if the room allows the web, gets web search and page reading. A page is read from the sender's computer, and the app refuses private addresses and local network names. That is a best-effort block on names and addresses, not a firewall.
- In a room with a repository, Claude Code's own file and command tools are switched off. Claude gets tools that act inside a container on the sender's computer. The container has one folder, the room's checkout, and never holds your Claude or git sign-in. It can reach the internet. Firewall rules block private addresses; that the rules are installed is tested, that they stop every route on every Docker setup is not. `--allow-local-network` turns the block off.
- Code from the repository runs in the container, including whatever other people's turns put there.
- Subagents and workflows get the same tools as Claude. If one of Claude Code's tools for the computer itself is called anyway, the app ends the turn and shares nothing from it.
- Visuals run in a sealed frame that cannot reach the rest of the page or the network.

### Known limits that are not bugs

- A web page or a file in the repository can contain text written to manipulate Claude. In a room without a repository the most it can reach is the conversation. In a room with a repository it could run commands in the container, change the room's branch, and send out what the container holds.
- The limit on wrong guesses counts by network address, so it does not stop someone with a great many addresses. That is why a code is long: 12 characters, about 59 bits. A room made before codes were this long keeps its 8-character code, about 40 bits, until its owner changes it.
- Behind a proxy, the relay needs `CO_OP_MODE_TRUST_PROXY` set to count each visitor apart. Set too high, it lets a visitor choose their own address.
- Without a password, anyone who can reach a relay can make rooms on it.
- Anyone in a room can change its settings, and none can be locked.
- Each app applies the room's model and effort. The relay cannot check them, but every reply shows which model answered.
- A watch link shows the whole room, and there is no list of watchers, only a count.
- There are no accounts. The relay's password is one password for everyone who makes rooms there.
- Host mode has not yet run on a real API key.
- Someone taking part from a browser trusts the relay's operator with the page that holds their keys, as someone with the app trusts them with the app.
- A message sent from a browser to a room with no host waits in line, using one of its 20 places, until a host joins, someone with the app takes it, or its sender withdraws it.
- Hosting rooms in the cloud has run only against fakes of Boat and of the model API. The VM's setup commands, with its two users, have also run on a throwaway copy of an Ubuntu 24.04 machine, but not on Boat.
- On the tests' fake machines, the two users are kept apart by the kernel only when the tests run as root; otherwise that part is modeled (see `docs/cloud.md`).
- A room hosted in the cloud spends the operator's key, up to its limits, for anyone with the room's code.
- Repositories through the GitHub App have run only against a stand-in for GitHub, which serves git by git's own `http-backend`. Fetching through the app reaches the whole repository: the proxy cannot narrow it to one branch.
