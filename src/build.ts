declare const __BUILD__: BuildStamp | undefined;

/** Which build of the app this is: the commit it was made from, and when that commit was made, in seconds. */
export interface BuildStamp {
  commit: string;
  time: number;
}

/** This build's stamp. Run from source, as the tests do, there is no build and so no stamp to speak of. */
export const BUILD: BuildStamp = typeof __BUILD__ === 'undefined' ? { commit: 'source', time: 0 } : __BUILD__;

/** Whether `other` should replace `mine`: it was made from a different commit, and a later one. */
export function isNewer(other: BuildStamp, mine: BuildStamp = BUILD): boolean {
  return other.commit !== mine.commit && other.time > mine.time;
}
