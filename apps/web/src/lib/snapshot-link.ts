/**
 * A snapshot link's address (`/snapshot/<token>`) is a bearer credential. The router puts a locale prefix in front of the route for a
 * visitor whose language is not the default (`/de/snapshot/<token>`), so the prefix is part of the match.
 */
const SNAPSHOT_PATH = /^(?:\/[a-z]{2})?\/snapshot(?:\/|$)/u;

export const isSnapshotPath = (pathname: string): boolean => SNAPSHOT_PATH.test(pathname);
