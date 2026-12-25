/**
 * The phone's one player for voice notes. It lives outside the chat's list, so a note plays on when its message is scrolled away, and a
 * second note takes the first one's place. A native player is made only for a note somebody plays, and is gone once another one is played,
 * the chat is left or refused, or the app goes to the background while it is paused.
 */

/** What of expo-audio's status is read here. */
export interface PlayerStatus {
    currentTime: number;
    duration: number;
    error?: string | null;
    playing: boolean;
}

/** The slice of a native player this uses. */
export interface NativePlayer {
    pause: () => void;
    play: () => void;
    /** Frees it: nothing may be called on it after. */
    remove: () => void;
    seekTo: (seconds: number) => Promise<void>;
}

export interface VoicePlayerTools {
    /** Makes a player for a file on the phone. It tells `onStatus` of every change. */
    create: (uri: string, onStatus: (status: PlayerStatus) => void) => NativePlayer;
    /** Readies the phone's sound for playback, also with the ringer off. */
    prepare: () => Promise<void>;
    wait: (ms: number) => Promise<void>;
}

export interface NoteRequest {
    /** The same for a note on every read of its chat. */
    key: string;
    /** Fetches the recording: its address on the phone, or `undefined` when it could not be had. */
    load: () => Promise<string | undefined>;
    threadId: string;
}

export interface NoteState {
    /** Seconds; `duration` is 0 until it is known. */
    currentTime: number;
    duration: number;
    key: string;
    phase: "failed" | "loading" | "paused" | "playing";
}

/** A player at its end stands a little before the length it states. */
const END_SECONDS = 0.1;

/**
 * A file on the phone starts at once. One that does not was refused: while a call holds the phone's sound, a native `play()` does nothing and
 * says nothing.
 */
const START_DEADLINE_MS = 5000;

/** iOS switches the audio session off 100 ms after a player pauses, which would cut off a recognizer started before that. */
const SESSION_SETTLE_MS = 150;

export const createVoicePlayer = (tools: VoicePlayerTools) => {
    /** The request that has the player: another one, or none, once its turn is over. */
    let turn: NoteRequest | undefined;
    let state: NoteState | undefined;
    let player: NativePlayer | undefined;
    /** The dictation that keeps notes silent. */
    let holder: symbol | undefined;
    const listeners = new Set<() => void>();
    const notify = (): void => {
        for (const listener of listeners) {
            listener();
        }
    };
    const show = (next: NoteState | undefined): void => {
        state = next;
        notify();
    };
    const free = (): void => {
        const old = player;

        player = undefined;
        old?.remove();
    };
    const close = (): void => {
        if (turn === undefined) {
            return;
        }

        turn = undefined;
        free();
        show(undefined);
    };
    /** Runs a step of `mine`; a failure is shown, unless its turn is over by then. */
    const attempt = async (mine: NoteRequest, step: () => Promise<void>): Promise<void> => {
        try {
            await step();
        } catch {
            if (turn === mine) {
                free();
                show({ currentTime: 0, duration: 0, key: mine.key, phase: "failed" });
            }
        }
    };
    /** Whether `mine` may still make a sound: another note, a dictation or leaving the chat can come first while something is waited for. */
    const isTurnOf = (mine: NoteRequest): boolean => turn === mine && holder === undefined;

    const hear = (mine: NoteRequest, { currentTime, duration, error, playing }: PlayerStatus): void => {
        if (turn !== mine || player === undefined) {
            return;
        }

        if (error) {
            free();
            show({ currentTime: 0, duration: 0, key: mine.key, phase: "failed" });

            return;
        }

        // Not playing yet is still loading, not paused.
        const silent = state?.phase === "loading" ? "loading" : "paused";

        show({ currentTime, duration, key: mine.key, phase: playing ? "playing" : silent });
    };

    const start = async (mine: NoteRequest): Promise<void> => {
        close();
        turn = mine;
        show({ currentTime: 0, duration: 0, key: mine.key, phase: "loading" });

        await attempt(mine, async () => {
            const uri = await mine.load();

            if (uri === undefined) {
                throw new Error("The recording could not be fetched.");
            }

            if (!isTurnOf(mine)) {
                return;
            }

            await tools.prepare();

            if (isTurnOf(mine)) {
                player = tools.create(uri, (status) => hear(mine, status));
                player.play();
                await tools.wait(START_DEADLINE_MS);
            }

            if (turn === mine && state?.phase === "loading") {
                throw new Error("The phone did not let the note play.");
            }
        });
    };

    const resume = async (mine: NoteRequest): Promise<void> => {
        await attempt(mine, async () => {
            await tools.prepare();

            if (state !== undefined && state.duration > 0 && state.currentTime >= state.duration - END_SECONDS) {
                await player?.seekTo(0);
            }

            if (isTurnOf(mine)) {
                player?.play();
            }
        });
    };

    return {
        /** Lets notes play again: `dictation` is over. Another one's silence stays. */
        allow: (dictation: symbol): void => {
            if (holder !== dictation) {
                return;
            }

            holder = undefined;
            notify();
        },
        close,
        /** Stops a note of a chat that `isRefused` names. */
        forget: (isRefused: (threadId: string) => boolean): void => {
            if (turn !== undefined && isRefused(turn.threadId)) {
                close();
            }
        },
        isHeld: (): boolean => holder !== undefined,

        /**
         * Silences the phone for a dictation, which would hear the note, and keeps Play off until `allow`. Resolves once a microphone may be
         * opened, and never rejects. A note that was still being fetched is let go.
         */
        silence: async (dictation: symbol): Promise<void> => {
            const wasPlaying = state?.phase === "playing";

            holder = dictation;

            try {
                if (state?.phase === "loading") {
                    close();
                } else if (wasPlaying) {
                    player?.pause();
                }
            } catch {
                // A dictation is not lost to a player that cannot be paused.
            }

            notify();

            if (wasPlaying) {
                await tools.wait(SESSION_SETTLE_MS);
            }
        },
        /** What is known of the note `key`: `undefined` for one that is not the player's. The same object until it changes. */
        stateOf: (key: string): NoteState | undefined => {
            if (state?.key !== key) {
                return undefined;
            }

            return state;
        },
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },

        /**
         * The app went to the background. iOS resumes a player by itself on return if unplugged headphones had paused it, aloud; so one that is
         * paused does not outlive this.
         */
        toBackground: (): void => {
            if (state?.phase === "paused") {
                close();
            }
        },
        /** The note's one button: plays it, pauses it, goes on, or tries again after a failure. */
        toggle: async (request: NoteRequest): Promise<void> => {
            const phase = state?.key === request.key ? state.phase : undefined;

            if (holder !== undefined || phase === "loading") {
                return;
            }

            if (phase === "playing") {
                player?.pause();
            } else if (phase === "paused" && turn !== undefined) {
                await resume(turn);
            } else {
                await start(request);
            }
        },
    };
};
