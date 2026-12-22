/**
 * The dispatch paths of the `lib/job-once.ts` functions the jobs queue consumer names (`queues.ts`).
 *
 * A module of its own with no imports: `queues.ts` is loaded by `alchemy.run.ts`, whose program (`tsconfig.deploy.json`) must not pull in
 * `_generated/internal` and, through it, the whole backend. `lib/job-once-refs.test.ts` pins each string to the generated reference, so a
 * rename fails a test rather than a deploy.
 */
export const RUN_JOB_ONCE_REF = "lib_job_once:runJobOnce";
export const LAPSE_UNCLAIMED_JOB_REF = "lib_job_once:lapseUnclaimedJob";
