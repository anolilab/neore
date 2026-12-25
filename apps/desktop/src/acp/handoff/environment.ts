import type { MoveEnvironment } from "../move/environment";

/** Everything a handoff needs from outside, so a test can swap each part. */
export interface HandoffEnvironment extends Pick<MoveEnvironment, "freeBytes" | "git" | "isSecret" | "locks" | "log" | "now" | "platform" | "run"> {
    /** The account's key for the hashes that leave this computer (`RepoKeys.key`), or `undefined` when it is not known. */
    key: () => Promise<string | undefined>;
    /** A folder under the app's own data for what this computer pushed (`push-record.ts`). Beside `scratch`, which is swept. */
    pushes: string;
    /** A folder under the app's own data, where a snapshot's index and objects are kept while it is judged. */
    scratch: string;
    sessions: Pick<MoveEnvironment["sessions"], "blocker" | "hold" | "isOpen">;
}
