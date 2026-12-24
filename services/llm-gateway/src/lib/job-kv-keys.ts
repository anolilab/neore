/**
 * The KV keys a video or music render job leaves behind, and how long each lives. Named here, below the routes, so
 * the render routes that write them and the account erasure that deletes them (`lib/erase-user.ts`) share one definition.
 */

/** How long a job's state lives in `RATE_LIMIT_KV` after its last write. */
export const JOB_STATE_TTL_SECONDS = 60 * 60 * 24;

/**
 * TTL for the video API-key indirection record. Must comfortably outlive the full queue retry chain (initial +
 * maxRetries × retryDelay + processing time); 2 hours is plenty for a chain that completes in under 10 minutes today.
 */
export const VIDEO_RENDER_SECRET_TTL_SECONDS = 2 * 60 * 60;

/** TTL for the music API-key indirection record. */
export const MUSIC_RENDER_SECRET_TTL_SECONDS = 60 * 60;

/** KV key under `RATE_LIMIT_KV` that holds a video job's state. */
export const videoJobKvKey = (jobId: string): string => `video_job:${jobId}`;

/** KV key under `RATE_LIMIT_KV` that holds a music job's state. */
export const musicJobKvKey = (jobId: string): string => `music_job:${jobId}`;

/** KV key under `CACHE_KV` that holds the resolved provider API key for a video job. */
export const videoRenderSecretKvKey = (jobId: string): string => `video_render_secret:${jobId}`;

/** KV key under `CACHE_KV` that holds the resolved provider API key for a music job. */
export const musicRenderSecretKvKey = (jobId: string): string => `music_render_secret:${jobId}`;
