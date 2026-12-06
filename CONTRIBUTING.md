# Contributing

This is a hobby project, kept up in spare time by its owner and a friend. Fixes and additions are welcome. For anything large, open an issue first and say what you have in mind, so that nobody spends evenings on something that will not fit.

## Getting set up

You need Node.js 22 or newer to run the tests. The built file itself runs on Node 18 and later.

```
git clone <the repository's address>
cd multiplayer
npm ci
npm run typecheck
npm run build
npm test
```

`npm run build` writes the app to `dist/multiplayer.cjs`. To try a change by hand without spending anything, start it with `node dist/multiplayer.cjs --runner sim`; see "Try it in two minutes" in the README.

The tests need no Claude sign-in: they use a stand-in for the `claude` program. They run in two ways:

- **Without Docker.** The tests for rooms with a repository are skipped, and the rest run. To be sure they are skipped on a computer that does have Docker, name an image that does not exist, as CI does: `MP_TEST_IMAGE=multiplayer-ci-no-such-image:none npm test`.
- **With Docker.** Have Docker running and the app's default image downloaded (`docker pull node:22-bookworm`), then `npm test` runs everything. `MP_TEST_IMAGE` can name another local image instead, as long as it has `bash`, the core utilities and `git`.

Where things are in `src/` is in the README's "Layout" section.

## What a change should come with

- Tests for any change in behaviour, in `test/`.
- The README brought up to date when something a person sees or does changes, including "Limits in this version".
- CI passing. It runs on every push and pull request (`.github/workflows/ci.yml`): typecheck, build and tests on Linux and Windows with Node 22 and 24, the tests with Docker on Linux, and the built file started as a relay on Node 18 and 20.

## Rules that hold the project together

1. **The app never reads, stores or sends anyone's Claude or Anthropic sign-in, and the relay never calls a model.** Each person paying for their own turns, on their own computer, is the point of the project, and Anthropic's terms require it. The app may ask Claude Code only whether it is signed in and how.
2. **When a message between the app and the relay changes, `PROTOCOL_VERSION` in `src/protocol.ts` goes up.** The relay turns away apps that speak another version, so the relay and the apps have to move together.
3. **The app is one file that needs nothing but Node.** Everything is bundled into `dist/multiplayer.cjs`, which the relay hands out and people run as it is. Every dependency ends up inside that file, so think twice before adding one.
4. **Secrets stay out of logs, events and anything a watcher receives.** That means room codes, watch links, member keys and the relay's password. They are what let people in, and logs and events reach people who should not have them.
5. **Text a person reads is plain, specific and in sentence case.** An error says what happened and what to do about it. The README shows the style.

## Licence of contributions

The project is under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`); see `LICENSE`. By sending a contribution, you agree that:

- it is licensed under `AGPL-3.0-only`, like the rest of the project, and
- the project's owner may also release the project, your contribution included, under other licences, including more permissive ones.

The owner may move the project to a more permissive licence later, and needs to be able to do that without tracking down every contributor.

## Security problems

Do not open a public issue for a security problem. See [SECURITY.md](SECURITY.md).
