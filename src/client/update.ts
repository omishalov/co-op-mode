import { createHash } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { BUILD, isNewer, type BuildStamp } from '../build.ts';
import { NAMES } from '../install.ts';
import type { OfferedBuild } from '../relay/handout.ts';
import { githubOffered } from '../protocol.ts';

/*
  Updating the app from its relay. A relay hands out the build it runs itself, so the app can ask it
  whether that build is a later one than its own, and fetch it.

  Nothing is fetched until the person says so. Asking the relay what it has is all that happens unasked.
*/

const APP_FILE = NAMES.app;

/** The most an app file may weigh. The real one is well under a megabyte. */
const MAX_BYTES = 30 * 1024 * 1024;

/** "https://relay.example.com" for a relay reached at "wss://relay.example.com/ws". */
export function httpBase(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  return url.origin;
}

async function get(url: string, timeoutMs: number): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: abort.signal, redirect: 'error', cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

/** What build the relay hands out. Null when it hands out none, cannot be reached, or answers something else. */
export async function relayBuild(relayUrl: string): Promise<OfferedBuild | null> {
  try {
    const answer = await get(`${httpBase(relayUrl)}/app/version`, 8000);
    if (!answer.ok) return null;
    const said = (await answer.json()) as Partial<OfferedBuild>;
    if (typeof said.commit !== 'string' || typeof said.time !== 'number' || typeof said.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(said.sha256)) return null;
    if (typeof said.bytes !== 'number' || said.bytes <= 0 || said.bytes > MAX_BYTES) return null;
    return { version: String(said.version ?? ''), protocol: Number(said.protocol) || 0, commit: said.commit, time: said.time, sha256: said.sha256, bytes: said.bytes };
  } catch {
    return null;
  }
}

/**
 * Whether making a room on the relay needs its password, as its /app/version says. A relay without a build to
 * hand out says it too, in its "not found" answer. Null when the relay cannot be reached or does not say, as an
 * older relay does not: the app then finds out only when making a room is refused.
 */
export async function relayAsksPassword(relayUrl: string): Promise<boolean | null> {
  return (await relayOffers(relayUrl))?.password ?? null;
}

/**
 * What the relay says about making rooms there: whether it needs its password, and whether a room can be hosted in
 * the cloud now (from protocol 17). Null when it could not be asked.
 */
export async function relayOffers(relayUrl: string): Promise<{ password: boolean | null; cloud: boolean; github: { install: string } | null } | null> {
  try {
    const answer = await get(`${httpBase(relayUrl)}/app/version`, 8000);
    if (!answer.ok && answer.status !== 404) return null;
    const said = (await answer.json()) as { makeRoomPassword?: unknown; cloud?: unknown; github?: unknown };
    return { password: typeof said.makeRoomPassword === 'boolean' ? said.makeRoomPassword : null, cloud: said.cloud === true, github: githubOffered(said.github) };
  } catch {
    return null;
  }
}

/** Whether the relay's build should be offered to the person: it is a later one than the build that is running. */
export function worthOffering(offered: OfferedBuild | null, mine: BuildStamp = BUILD): offered is OfferedBuild {
  return offered !== null && isNewer(offered, mine);
}

/**
 * Fetches the build the relay offered and puts it in place of the app's own file. The file is only
 * replaced once all of it has arrived and is, byte for byte, what the relay said it would be. The build it
 * replaces is kept beside it, with ".previous" added to its name.
 */
export async function fetchUpdate(relayUrl: string, offered: OfferedBuild, self: string): Promise<void> {
  const answer = await get(`${httpBase(relayUrl)}/app/${APP_FILE}`, 120_000);
  if (!answer.ok) throw new Error(`The relay answered ${answer.status} when asked for the app.`);
  const data = Buffer.from(await answer.arrayBuffer());
  if (data.length !== offered.bytes || createHash('sha256').update(data).digest('hex') !== offered.sha256) {
    throw new Error('What arrived is not the build the relay offered, so it was not installed. Try again in a moment.');
  }
  if (!data.subarray(0, 64).toString('utf8').startsWith('#!/usr/bin/env node')) throw new Error('What the relay sent is not the app, so it was not installed.');
  const fresh = `${self}.new`;
  const previous = `${self}.previous`;
  writeFileSync(fresh, data);
  try {
    rmSync(previous, { force: true });
    renameSync(self, previous);
    try {
      renameSync(fresh, self);
    } catch (err) {
      // Put the old build back, so there is still an app to start.
      renameSync(previous, self);
      throw err;
    }
  } catch (err) {
    rmSync(fresh, { force: true });
    throw new Error(`The new build could not be put in place: ${(err as Error).message}`);
  }
}
