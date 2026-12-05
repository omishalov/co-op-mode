import { isIP } from 'node:net';

/*
  Which network address a request to the relay came from, for counting wrong guesses.

  Directly, that is the socket's own address. Behind a proxy, every request comes from the proxy, and the
  person's address is in the X-Forwarded-For header, which each proxy adds to on the right. Anyone can send
  that header with whatever they like in it, so only the entries the relay's own proxies wrote are believed:
  with n proxies in front, the n-th entry from the right. Further left is whatever the visitor sent.
*/

/** The entries of an X-Forwarded-For header, left to right. Node joins repeated headers with commas. */
export function forwardedEntries(header: string | string[] | undefined): string[] {
  const text = Array.isArray(header) ? header.join(',') : (header ?? '');
  return text
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** An address as a proxy wrote it, without a port or brackets. Null for anything that is not an address. */
function bare(entry: string): string | null {
  let text = entry.replace(/^"|"$/g, '');
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed) text = bracketed[1]!;
  else if (/^[\d.]+:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(':'));
  return isIP(text.replace(/%.*$/, '')) ? text : null;
}

/** The eight 16-bit groups of an IPv6 address that isIP has already accepted. */
function groups6(address: string): number[] {
  let text = address.toLowerCase().replace(/%.*$/, '');
  // An IPv4 address written at the end stands for the last two groups.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const middle = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...middle, ...right].map((group) => parseInt(group, 16));
}

/**
 * The key wrong guesses are counted under. An IPv4 address is itself. An IPv6 address counts by its first
 * 64 bits, since one person is usually given a whole /64 and could otherwise use a new address for every guess.
 * An IPv4 address written as IPv6 (::ffff:1.2.3.4) is the IPv4 address.
 */
export function limitKey(address: string): string {
  const text = address.replace(/%.*$/, '');
  if (isIP(text) === 4) return text;
  if (isIP(text) !== 6) return address || 'unknown';
  const g = groups6(text);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

/**
 * Where a request came from, as the key its wrong guesses are counted under. `trustProxies` is how many proxies
 * sit in front of the relay. At 0 no forwarding header is read at all. Otherwise the address is the entry that
 * many places from the right of X-Forwarded-For; when the header is missing, too short, or that entry is not an
 * address, it is the socket's own.
 */
export function clientAddress(socketAddress: string | undefined, forwarded: string | string[] | undefined, trustProxies: number): string {
  let address = socketAddress ?? '';
  if (trustProxies >= 1) {
    const entries = forwardedEntries(forwarded);
    const picked = entries.length >= trustProxies ? bare(entries[entries.length - trustProxies]!) : null;
    if (picked) address = picked;
  }
  return limitKey(address);
}
