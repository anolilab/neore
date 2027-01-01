/**
 * IPC names for the dictation window. Shared by the main process and the window's own preload.
 * The site never sees these: `index.ts` accepts them from the dictation window's page alone.
 */
export const DICTATION_CHANNEL = {
    /** Page → main: one chunk of 16 kHz mono signed 16-bit little-endian samples. */
    audio: "neore:dictation:audio",
    /** Page → main: the Cancel button. */
    cancel: "neore:dictation:cancel",
    /** Page → main: after a stop, the last chunk has been sent. */
    ended: "neore:dictation:ended",
    /** Page → main: capture failed; the argument is one of `CAPTURE_FAILURES`. */
    failed: "neore:dictation:failed",
    /** Page → main: the Finish button of a locked recording. */
    finish: "neore:dictation:finish",
} as const;

/** Main → page. */
export const DICTATION_EVENT = {
    /** The recording goes on without the keys; the argument is a `LockedView`. It can come twice. */
    locked: "neore:dictation:locked",
    /** Stop the microphone, send the last chunk, then answer `ended`. */
    stop: "neore:dictation:stop",
    /** The microphone is off and the text of a locked recording is being made. */
    transcribing: "neore:dictation:transcribing",
} as const;

/** What the page shows of a locked recording. */
export interface LockedView {
    /** The shortcut as a person reads it. */
    shortcut: string;
    /** `Date.now()` when the recording began. */
    startedAt: number;
}

/** What the page may report about capture. The main process words the message, so the page picks from a closed list. `lost`: it worked, then went away. */
export const CAPTURE_FAILURES = ["denied", "no-device", "error", "lost"] as const;

export type CaptureFailure = (typeof CAPTURE_FAILURES)[number];

export const SAMPLE_RATE = 16_000;

/** The key is up a moment after the last word; capture runs on briefly so the end of it is not clipped. */
export const RELEASE_GRACE_MS = 150;

/** A locked recording ends after this, as if the shortcut had been pressed. */
export const LOCKED_RECORDING_MS = 600_000;
/** How long before that end the person is told. */
export const LIMIT_WARNING_MS = 60_000;
