/**
 * The phone's one player for voice notes. It lives outside the chat's list, so a note plays on when its message is scrolled away, and a
 * second note takes the first one's place. A native player is made only for a note somebody plays, and is gone once another one is played,
 * the person dictates, the chat is left or refused, or the app goes to the background.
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
    /** Calls `listener` each time the app goes to the background. */
    onBackground: (listener: () => void) => void;
    /** Readies the phone's sound for playback, also with the ringer off. */
    prepare: () => Promise<void>;
    wait: (ms: number) => Promise<void>;
}

export interface NoteRequest {
    /** Drops the fetched file, which could not be played: the next `load` fetches it anew. */
    discard: () => void;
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
    /** Counts the times a note was told to play: a deadline is for its own one only. */
    let plays = 0;
    /** The dictations that keep notes silent: a chat can be opened over one whose recognizer still listens. */
    const holders = new Set<symbol>();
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

        try {
            old?.remove();
        } catch {
            // Gone already.
        }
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
    const isTurnOf = (mine: NoteRequest): boolean => turn === mine && holders.size === 0;

    const hear = (mine: NoteRequest, { currentTime, duration, error, playing }: PlayerStatus): void => {
        if (turn !== mine || player === undefined) {
            return;
        }

        if (error) {
            mine.discard();
            free();
            show({ currentTime: 0, duration: 0, key: mine.key, phase: "failed" });

            return;
        }

        // Not playing yet is still loading, not paused.
        const silent = state?.phase === "loading" ? "loading" : "paused";

        show({ currentTime, duration, key: mine.key, phase: playing ? "playing" : silent });
    };

    /** Plays, and fails if the phone does not let it. */
    const playNow = async (mine: NoteRequest): Promise<void> => {
        plays += 1;

        const play = plays;

        player?.play();
        await tools.wait(START_DEADLINE_MS);

        if (turn === mine && play === plays && state?.phase === "loading") {
            throw new Error("The phone did not let the note play.");
        }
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
                await playNow(mine);
            }
        });
    };

    const resume = async (mine: NoteRequest): Promise<void> => {
        const from = state;

        if (from !== undefined) {
            show({ ...from, phase: "loading" });
        }

        await attempt(mine, async () => {
            await tools.prepare();

            if (from !== undefined && from.duration > 0 && from.currentTime >= from.duration - END_SECONDS) {
                await player?.seekTo(0);
            }

            if (isTurnOf(mine)) {
                await playNow(mine);
            }
        });
    };

    // iOS and Android both pause a player in the background and may resume it on return by themselves, aloud if headphones were pulled out.
    tools.onBackground(close);

    return {
        /** Lets notes play again: `dictation` is over. Another one's silence stays. */
        allow: (dictation: symbol): void => {
            holders.delete(dictation);
            notify();
        },
        close,
        /** Stops a note of one of these chats, which the reader may no longer see. */
        forget: (threadIds: ReadonlyArray<string>): void => {
            if (turn !== undefined && threadIds.includes(turn.threadId)) {
                close();
            }
        },
        isHeld: (): boolean => holders.size > 0,

        /**
         * Silences the phone for a dictation, which would hear a note, and keeps Play off until `allow`. Resolves once a microphone may be opened.
         * The player goes, also a paused one: after a call or a navigation prompt the phone can start it again by itself.
         */
        silence: async (dictation: symbol): Promise<void> => {
            const isHadPlayer = player !== undefined;

            holders.add(dictation);
            close();
            notify();

            if (isHadPlayer) {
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
        /** The note's one button: plays it, pauses it, goes on, or tries again after a failure. */
        toggle: async (request: NoteRequest): Promise<void> => {
            const phase = state?.key === request.key ? state.phase : undefined;

            if (phase === "loading" || holders.size > 0) {
                return;
            }

            if (phase === "playing") {
                player?.pause();
            } else if (turn !== undefined && phase === "paused") {
                await resume(turn);
            } else {
                await start(request);
            }
        },
    };
};
