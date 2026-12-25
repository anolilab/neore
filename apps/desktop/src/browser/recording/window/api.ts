import type { Recording } from "../store";

/** What the window's preload exposes as `window.neoreRecording`. */
export interface RecordingApi {
    load: () => Promise<Recording>;
    /** A picture as a JPEG file. */
    picture: (index: number) => Promise<Uint8Array<ArrayBuffer>>;
    /** Saves a video where the person chooses. `false` when they chose nowhere. */
    save: (video: Uint8Array) => Promise<boolean>;
}

declare global {
    var neoreRecording: RecordingApi;
}
