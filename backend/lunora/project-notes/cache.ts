/**
 * The name a project's cached team notes are stored under (`actionCache`), so an erasure can drop every entry of one project.
 * Imports nothing: the erasure and the run's loader both name it.
 */
export const teamNotesCacheName = (projectId: string): string => `team-notes:${projectId}`;

/** How long a cached copy lives at most, which bounds a revision bump that was lost. */
export const TEAM_NOTES_CACHE_TTL_MS = 60_000;
