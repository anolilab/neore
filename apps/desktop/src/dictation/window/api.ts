import type { CaptureFailure, LockedView } from "../channels";

/** What the dictation window's preload gives its page (`window.neoreDictation`): audio and a few signals out, what to show in. */
export interface DictationWindowApi {
    /** One chunk of 16 kHz mono signed 16-bit little-endian samples. */
    audio: (chunk: ArrayBuffer) => void;
    cancel: () => void;
    /** After a stop: the last chunk has been sent. */
    ended: () => void;
    failed: (failure: CaptureFailure) => void;
    finish: () => void;
    /** The recording goes on without the keys. */
    onLocked: (handler: (view: LockedView) => void) => void;
    /** The main process says the recording is over. */
    onStop: (handler: () => void) => void;
    /** The text of a locked recording is being made. */
    onTranscribing: (handler: () => void) => void;
}
